import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import { validateSharedControlV6History } from "../pro/control-v6-shared-history.ts";
import { referenceNodeImage } from "../pro/artifact-fixture.ts";

const owner = generateKeyPairSync("ed25519");
const metadataOwner = generateKeyPairSync("ed25519");
const foreignOwner = generateKeyPairSync("ed25519");
const runtimeId = "shared-control-history-runtime";
const sourceServerIds = [
  "11111111-1111-4111-8111-111111111111",
  "22222222-2222-4222-8222-222222222222",
];
const providerId = "33333333-3333-4333-8333-333333333333";
const generationId = "44444444-4444-4444-8444-444444444444";
const metadataId = "55555555-5555-4555-8555-555555555555";
const publicKey = (pair) => pair.publicKey.export({ type: "spki", format: "pem" }).toString();

function generation(id = generationId, pair = owner, changes = {}, image = referenceNodeImage) {
  const binding = {
    generation: id,
    runtimeId,
    containerId: "a".repeat(64),
    artifactHash: "b".repeat(64),
    ...changes,
  };
  const data = {
    version: 1,
    binding,
    action: "fenced",
    image,
    exitCode: 137,
    finishedAt: "2026-10-28T20:00:00Z",
    removed: true,
  };
  const body = Buffer.from(JSON.stringify(data)).toString("base64url");
  const signature = sign(null, Buffer.from(body), pair.privateKey).toString("base64url");

  return {
    id,
    runtime_id: binding.runtimeId,
    container_id: binding.containerId,
    artifact_hash: binding.artifactHash,
    state: "retired",
    boot_id: null,
    fencing_evidence: { ...binding, action: "fenced", proof: `v2.${body}.${signature}` },
  };
}

function fixture(rows = [generation()]) {
  const allocations = rows.map((row) => ({
    generation: row.id,
    rows: [{ server_id: sourceServerIds[0], units: 13 }],
  }));
  const operations = rows.map((row) => ({
    generation: row.id,
    counts: { unsettled: 0, foreign_source: 1, unknown: 0 },
    records: 1,
  }));
  const queries = [];
  const unknownOperations = [];
  const providerRows = [];
  const generationPages = [];
  const sparse = {
    generationCounts: undefined,
    envelopes: undefined,
    envelopeGeneration: undefined,
  };
  const history = {
    known: [],
    expectedOperationCount: rows.length,
    runtimeId,
    sourceServerIds,
    sharedOwnerPublicKey: publicKey(owner),
  };
  const client = {
    async query(request) {
      const text = typeof request === "string" ? request : request.text;
      const values = typeof request === "string" ? [] : request.values;
      assert.match(text, /^SELECT /u, "History validation must never perform a mutation");
      queries.push({ text, values });

      if (text.startsWith("SELECT count(*)::integer AS count FROM pqe_control.generations")) {
        return {
          rows: sparse.generationCounts ?? [
            { count: rows.filter((row) => row.id !== values[0]).length },
          ],
        };
      }
      if (text.startsWith("SELECT id::text AS generation_id")) {
        return {
          rows: rows
            .filter((row) => row.id !== values[0] && (values[1] === null || row.id > values[1]))
            .sort((left, right) => left.id.localeCompare(right.id))
            .slice(0, 64)
            .map((row) => ({ generation_id: row.id })),
        };
      }
      if (text.includes("jsonb_agg(to_jsonb(flags)")) {
        const selected = operations.filter(
          (entry) => entry.generation !== values[0] && values[1].includes(entry.generation),
        );
        const records = selected.reduce((sum, entry) => sum + entry.records, 0);
        const flags = selected
          .filter((entry) => entry.counts.unsettled !== 0 || entry.counts.unknown !== 0)
          .map((entry) => ({
            generation: entry.generation,
            unsettled: entry.counts.unsettled,
            unknown: entry.counts.unknown,
          }));
        const overridden =
          sparse.envelopeGeneration === undefined || values[1].includes(sparse.envelopeGeneration);
        const envelopes = overridden ? sparse.envelopes : undefined;

        return {
          rows: (envelopes ?? [{ count: flags.length, flags }]).map((envelope) => ({
            operations: records,
            ...envelope,
          })),
        };
      }
      if (text.includes("FROM pqe_control.generations")) {
        if (generationPages.length > 0) {
          return { rows: generationPages.shift() };
        }

        return {
          rows: rows
            .filter((row) => row.id !== values[0] && (values[1] === null || row.id > values[1]))
            .sort((left, right) => left.id.localeCompare(right.id))
            .slice(0, 64),
        };
      }
      if (text.includes("FROM pqe_control.provider_identity")) {
        return { rows: [{ provider_id: providerId }] };
      }
      if (text.includes("FROM pqe_control.allocations")) {
        return { rows: allocations.find((entry) => entry.generation === values[0])?.rows ?? [] };
      }
      if (text.startsWith("SELECT operation_id,phase,resource_identity,unknown_remote_outcomes")) {
        return {
          rows: unknownOperations.find((entry) => entry.generation === values[0])?.rows ?? [],
        };
      }
      if (text.includes("FROM pqe_control.provider_operations p")) {
        return {
          rows: providerRows.filter(
            (row) => row.provider_id === values[0] && row.operation_id === values[1],
          ),
        };
      }
      if (text.includes("FROM pqe_control.operations")) {
        const counts = operations.find((entry) => entry.generation === values[0])?.counts;
        return { rows: counts ? [counts] : [] };
      }

      throw new Error("UNEXPECTED_HISTORY_QUERY");
    },
  };

  return {
    client,
    history,
    rows,
    allocations,
    operations,
    queries,
    unknownOperations,
    providerRows,
    generationPages,
    sparse,
  };
}

function closedRemoteHistory() {
  const value = fixture();
  value.operations[0].counts.unknown = 1;
  value.allocations[0].rows.push({ server_id: providerId, units: 6 });
  value.unknownOperations.push({
    generation: generationId,
    rows: [
      {
        operation_id: "identified-delivery",
        phase: "settled",
        unknown_remote_outcomes: 1,
        resource_identity: {
          generation: generationId,
          providerId,
          operationId: "d".repeat(64),
          capacityScope: "local_and_remote",
        },
      },
    ],
  });
  value.providerRows.push({
    provider_id: providerId,
    operation_id: "d".repeat(64),
    generation: generationId,
    owner_generation: "66666666-6666-4666-8666-666666666666",
    owner_runtime: runtimeId,
    owner_container: "e".repeat(64),
    state: "settled",
    outcome: "cancelled",
    revision: "2",
    owner_state: "retired",
  });

  return value;
}

function nativeMetadataHistory() {
  const row = generation(metadataId, metadataOwner);
  row.boot_id = generationId;
  const value = fixture([row]);
  value.operations[0].counts.foreign_source = 0;
  value.history.known.push({
    binding: {
      generation: row.id,
      runtimeId,
      containerId: row.container_id,
      artifactHash: row.artifact_hash,
    },
    publicKey: publicKey(metadataOwner),
  });

  return value;
}

for (const [name, envelopes] of [
  ["missing envelope", []],
  [
    "duplicate envelopes",
    [
      { count: 0, flags: [] },
      { count: 0, flags: [] },
    ],
  ],
  ["missing flag array", [{ count: 0 }]],
  ["null flag array", [{ count: 0, flags: null }]],
  ["coerced count", [{ count: "0", flags: [] }]],
  ["truncated flag array", [{ count: 1, flags: [] }]],
  ["excessive declared count", [{ count: 4097, flags: [] }]],
  ["unknown envelope fields", [{ count: 0, flags: [], extra: true }]],
  [
    "zero sparse counters",
    [{ count: 1, flags: [{ generation: generationId, unsettled: 0, unknown: 0 }] }],
  ],
  [
    "negative counters",
    [{ count: 1, flags: [{ generation: generationId, unsettled: -1, unknown: 1 }] }],
  ],
  [
    "coerced counters",
    [{ count: 1, flags: [{ generation: generationId, unsettled: 0, unknown: "1" }] }],
  ],
  [
    "foreign identifier shape",
    [{ count: 1, flags: [{ generation: "untrusted", unsettled: 0, unknown: 1 }] }],
  ],
  [
    "unknown flag fields",
    [{ count: 1, flags: [{ generation: generationId, unsettled: 0, unknown: 1, extra: true }] }],
  ],
  [
    "duplicate flag IDs",
    [
      {
        count: 2,
        flags: [
          { generation: generationId, unsettled: 0, unknown: 1 },
          { generation: generationId, unsettled: 0, unknown: 2 },
        ],
      },
    ],
  ],
]) {
  test(`shared history rejects ${name} before generation lookup or capacity evidence`, async () => {
    const value = fixture();
    value.sparse.envelopes = envelopes;

    await assert.rejects(validateSharedControlV6History(value.client, value.history));
    assert.equal(
      value.queries.some((query) => query.text.startsWith("SELECT id::text,")),
      false,
    );
    assert.equal(
      value.queries.some((query) => query.text.includes("FROM pqe_control.allocations")),
      false,
    );
  });
}

test("shared history rejects operation flags belonging to an unobserved generation", async () => {
  const value = fixture();
  value.sparse.envelopes = [
    { count: 1, flags: [{ generation: metadataId, unsettled: 0, unknown: 1 }] },
  ];

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_UNMATCHED_OPERATION_FLAGS/u,
  );
});

test("shared history detects an omitted clean generation even without operation flags", async () => {
  const value = fixture([generation(), generation(metadataId)]);
  value.generationPages.push([value.rows[0]]);

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_GENERATION_COUNT/u,
  );
});

test("shared history rejects same-cardinality generation substitution after the ID census", async () => {
  const value = fixture([generation(), generation(metadataId)]);
  const foreignId = "66666666-6666-4666-8666-666666666666";
  value.generationPages.push([value.rows[0], generation(foreignId)]);

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_GENERATION_SET_CHANGED/u,
  );
  assert.equal(
    value.queries.some(
      (query) =>
        query.text.includes("FROM pqe_control.allocations") && query.values[0] === foreignId,
    ),
    false,
  );
});

test("shared history bounds generation cardinality before aggregating operations", async () => {
  const value = fixture();
  value.sparse.generationCounts = [{ count: 4097 }];

  await assert.rejects(validateSharedControlV6History(value.client, value.history));
  assert.equal(value.queries.length, 1);
  assert.equal(
    value.queries.some((query) => query.text.includes("jsonb_agg(")),
    false,
  );
});

test("owned native operation counts must match the independently read sparse snapshot", async () => {
  const value = nativeMetadataHistory();
  value.sparse.envelopeGeneration = metadataId;
  value.sparse.envelopes = [
    { count: 1, flags: [{ generation: metadataId, unsettled: 0, unknown: 1 }] },
  ];

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_OPERATION_FLAGS_CHANGED/u,
  );
});

test("retired reviewed worker artifacts remain verifiable after a successor private package", async () => {
  const artifactHash = "3e664b41c7e2a28b13abbde53fcc8d12a7c1b5398b4b52b3d473855dd5fe845b";
  const image = "sha256:68102f7fb38957732865d7c9a767d2fb386391d8e4eb885742e439caacd20201";
  const value = fixture([generation(generationId, owner, { artifactHash }, image)]);
  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);

  value.rows[0] = generation(generationId, owner, { artifactHash }, `sha256:${"f".repeat(64)}`);
  await assert.rejects(validateSharedControlV6History(value.client, value.history));
});

for (const [artifactHash, image] of [
  [
    "a659329d71ce7cc90c31bb84ec80d4749a557673140a7744e90589f136af00ca",
    "sha256:2d335918279c234d4ef1b789a88781fc2037f5b0f89a72061582863c331ce796",
  ],
  [
    "1d92a2edbdc4c284d1d4791165024df735e96aabc9ade6fdb9d6a19e208f3309",
    "sha256:965ecd56f5f3a20cad4f9a7fcf313db372ff6aa2ead9c12733a403f2c00448b2",
  ],
  [
    "2251c12a84a9bc3c6f50668f049d9f4aac7ed3436c85106c5aaf42f2b4f43e8e",
    "sha256:94ed4f055a4bb7e527a6c2b3ec31c2f36cd5582b8cfb3a344d921b1aecd3b765",
  ],
  [
    "fa8131cca6b8710a568edaaa4654985831c35f27bc8e0bd411b8bc2ce3d61e71",
    "sha256:e4433d1c9ab3fbcb2a291f63526df683ef0aa959c111511c058a49ae7529b10c",
  ],
  [
    "f259dd9d991467e4c576d14ddb38237dc3d773235731ca5796a42d106877b8f4",
    "sha256:8e3752d3b66f3547d4b2b1f423f89b01eb41646521f1fb6d37d9629765a95982",
  ],
  [
    "04879785a3ee96ff43143dfeac385fbb0f42db0e25bb64792382de23b40a95a3",
    "sha256:d3f4803bd1f629357b44fe4c01406c7f19971522ba4ef8225e7832ff217ddd99",
  ],
  [
    "0a8385d63726a69421816ce7eafc10a068e87c7e772f7bc9846557b1dabc7679",
    "sha256:f4aeaf614e64e3bc6c92087f9b9829e645cb41b7d00a351a17af2444170dcab9",
  ],
  [
    "0e19fa1c2efc7ae23865af3e230f8f18cbb49a87e6774631016d5def389c9cd9",
    "sha256:67d49a903652182a5ec603f01fe11f0bebb9ab41086ffc2869f1cd051306f386",
  ],
  [
    "ac9c482b0a6fb7426158e8514908fc61f353c2228de82c1712434e1f86808ac1",
    "sha256:0f383d3f37aec8585e7df5b26e81720722233f96439702079ea2810482f8b8a5",
  ],
  [
    "ede48efefd8014a7cb97bd179f9b1a07b189284bbe4a01d40d389046d36a93f3",
    "sha256:0fdb732288cb2b710554ea04025b456c47e86e2d77ae98a21ba5d6565074ce80",
  ],
  [
    "901dbcfcbffed7cc2418dae5a7b52dbdc966a3d23c730a97aa93dc34fbf9dfae",
    "sha256:56a56bd7a6362a7234c2d9e7e976b47082d55adc58c1df8b49d8c5b9f19a4bb3",
  ],
  [
    "745c95fb74bb0087a69c476af615f85a74548ba8ac55fe1d2c6390abc08824e8",
    "sha256:8758c39912a2d0602984e16ab1e9089530681eb1a905b1f355a80840f5fcd117",
  ],
  [
    "de1b57212f2153868b8ad5e80c89fe890b8587878071e9b184063c9bfac79aa9",
    "sha256:c52aee14f5ca34afcadb903ca2808115b1c9a905faf48d0e9da4ea01da4c1778",
  ],
  [
    "f438b6fd6ad5e43865e283cd080ebddf6d3366b680258937a43f6f1542715d33",
    "sha256:c02ad62591157199a8e0e4e561b71910fa4ef52ab06f1b4b4d0c3dfaef6ccc39",
  ],
  [
    "2a3e81be9186d6316706f851611dcb76b6f87fa87d5f411c5e18b2aed8f782e7",
    "sha256:3b06e1daa0e4f0919182b528a4146da021a9b85cef958b2fe1141ea65e43ab95",
  ],
  [
    "6a48027c208e119a589d805b34f1d1195786b928b84a3da3c1f9b1d4b128b948",
    "sha256:854633251d762badba80e506657ed950db49ea9d3abbb4678e272d162721410f",
  ],
]) {
  test(`the frozen worker retains its exact historical image binding: ${artifactHash}`, async () => {
    const value = fixture([generation(generationId, owner, { artifactHash }, image)]);
    assert.equal(await validateSharedControlV6History(value.client, value.history), 1);

    value.history.qualifiedWorkerArtifact = { artifactHash, image: `sha256:${"f".repeat(64)}` };
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
    delete value.history.qualifiedWorkerArtifact;

    value.rows[0] = generation(generationId, owner, { artifactHash }, `sha256:${"f".repeat(64)}`);
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

test("a qualified successor preserves the retained rc8 binding and still rejects foreign receipts", async () => {
  const artifactHash = "de1b57212f2153868b8ad5e80c89fe890b8587878071e9b184063c9bfac79aa9";
  const image = "sha256:c52aee14f5ca34afcadb903ca2808115b1c9a905faf48d0e9da4ea01da4c1778";
  const value = fixture([generation(generationId, owner, { artifactHash }, image)]);
  value.history.qualifiedWorkerArtifact = {
    artifactHash: "6b2b573bc3b7ceee2c4edae779ea30f39883083177a22b3409dcb64dee21dea6",
    image: "sha256:ed6961d69bc4c142e7ff584982405378b10b68016f9c0b1a05bd11f57f3ead51",
  };
  const before = JSON.stringify(value.rows);

  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);
  assert.equal(JSON.stringify(value.rows), before);

  value.rows[0] = generation(generationId, foreignOwner, { artifactHash }, image);
  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_FENCE_INVALID/u,
  );

  value.rows[0] = generation(generationId, owner, { artifactHash }, `sha256:${"f".repeat(64)}`);
  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_FENCE_INVALID/u,
  );
});

test("a historical unknown counter requires exact positive remote settlement and remains unchanged", async () => {
  const value = closedRemoteHistory();
  const before = JSON.stringify({
    rows: value.rows,
    allocations: value.allocations,
    operations: value.operations,
    unknownOperations: value.unknownOperations,
    providerRows: value.providerRows,
  });

  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);
  assert.equal(
    JSON.stringify({
      rows: value.rows,
      allocations: value.allocations,
      operations: value.operations,
      unknownOperations: value.unknownOperations,
      providerRows: value.providerRows,
    }),
    before,
  );
  assert.equal(value.operations[0].counts.unknown, 1);
});

for (const [name, change] of [
  [
    "missing provider allocation",
    (value) => {
      value.allocations[0].rows.pop();
    },
  ],
  [
    "missing positive provider row",
    (value) => {
      value.providerRows.length = 0;
    },
  ],
  [
    "running provider work",
    (value) => {
      value.providerRows[0].state = "running";
    },
  ],
  [
    "unknown provider work",
    (value) => {
      value.providerRows[0].state = "unknown";
    },
  ],
  [
    "active provider owner",
    (value) => {
      value.providerRows[0].owner_state = "active";
    },
  ],
  [
    "foreign provider owner runtime",
    (value) => {
      value.providerRows[0].owner_runtime = "foreign";
    },
  ],
  [
    "foreign remote worker generation",
    (value) => {
      value.providerRows[0].generation = metadataId;
    },
  ],
  [
    "foreign resource generation",
    (value) => {
      value.unknownOperations[0].rows[0].resource_identity.generation = metadataId;
    },
  ],
  [
    "foreign resource provider",
    (value) => {
      value.unknownOperations[0].rows[0].resource_identity.providerId = metadataId;
    },
  ],
  [
    "local-only resource scope",
    (value) => {
      value.unknownOperations[0].rows[0].resource_identity.capacityScope = "local_io";
    },
  ],
  [
    "nonterminal control operation",
    (value) => {
      value.unknownOperations[0].rows[0].phase = "debt";
    },
  ],
  [
    "incomplete counter proof",
    (value) => {
      value.operations[0].counts.unknown = 2;
    },
  ],
  [
    "missing unknown operation",
    (value) => {
      value.unknownOperations[0].rows.length = 0;
    },
  ],
  [
    "zero terminal revision",
    (value) => {
      value.providerRows[0].revision = "0";
    },
  ],
  [
    "duplicate provider rows",
    (value) => {
      value.providerRows.push({ ...value.providerRows[0] });
    },
  ],
]) {
  test(`historical unknown counters refuse ${name}`, async () => {
    const value = closedRemoteHistory();
    change(value);

    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

for (const duplicateRemoteIdentity of [false, true]) {
  test(`unknown history validates complete duplicate batches before provider lookup: ${duplicateRemoteIdentity}`, async () => {
    const value = closedRemoteHistory();
    const original = value.unknownOperations[0].rows[0];
    value.operations[0].counts.unknown = 2;
    value.unknownOperations[0].rows.push({
      ...original,
      operation_id: duplicateRemoteIdentity ? "another-control-operation" : original.operation_id,
    });

    await assert.rejects(validateSharedControlV6History(value.client, value.history));
    assert.equal(
      value.queries.some((query) => query.text.includes("FROM pqe_control.provider_operations p")),
      false,
    );
  });
}

test("shared control history permits an empty initial ledger without an owner key", async () => {
  const value = fixture([]);
  delete value.history.sharedOwnerPublicKey;
  assert.equal(await validateSharedControlV6History(value.client, value.history), 0);
  assert.equal(
    value.queries.filter((query) => query.text.startsWith("SELECT id::text,")).length,
    1,
  );
  assert.equal(
    value.queries.some((query) => query.text.includes("FROM pqe_control.allocations")),
    false,
  );
});

test("shared retired production workers require the independently qualified artifact and image", async () => {
  const qualifiedWorkerArtifact = {
    artifactHash: "d".repeat(64),
    image: `sha256:${"e".repeat(64)}`,
  };
  const row = generation(
    generationId,
    owner,
    { artifactHash: qualifiedWorkerArtifact.artifactHash },
    qualifiedWorkerArtifact.image,
  );
  const value = fixture([row]);
  value.history.qualifiedWorkerArtifact = qualifiedWorkerArtifact;

  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);
  assert.ok(value.queries.every((request) => request.text.startsWith("SELECT ")));
});

for (const [name, change] of [
  [
    "missing qualification",
    (value) => {
      delete value.history.qualifiedWorkerArtifact;
    },
  ],
  [
    "different artifact hash",
    (value) => {
      value.history.qualifiedWorkerArtifact.artifactHash = "f".repeat(64);
    },
  ],
  [
    "different image",
    (value) => {
      value.history.qualifiedWorkerArtifact.image = `sha256:${"f".repeat(64)}`;
    },
  ],
  [
    "malformed image",
    (value) => {
      value.history.qualifiedWorkerArtifact.image = "unqualified:latest";
    },
  ],
  [
    "foreign signature",
    (value) => {
      const artifact = value.history.qualifiedWorkerArtifact;
      value.rows[0] = generation(
        generationId,
        foreignOwner,
        { artifactHash: artifact.artifactHash },
        artifact.image,
      );
    },
  ],
]) {
  test(`shared production history refuses ${name}`, async () => {
    const artifact = { artifactHash: "d".repeat(64), image: `sha256:${"e".repeat(64)}` };
    const value = fixture([
      generation(generationId, owner, { artifactHash: artifact.artifactHash }, artifact.image),
    ]);
    value.history.qualifiedWorkerArtifact = artifact;
    change(value);

    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

test("retained efc97f94 worker fences remain exact after a successor package", async () => {
  const artifactHash = "6b2b573bc3b7ceee2c4edae779ea30f39883083177a22b3409dcb64dee21dea6";
  const image = "sha256:ed6961d69bc4c142e7ff584982405378b10b68016f9c0b1a05bd11f57f3ead51";
  const successor = { artifactHash: "d".repeat(64), image: `sha256:${"e".repeat(64)}` };
  const value = fixture([generation(generationId, owner, { artifactHash }, image)]);
  value.history.qualifiedWorkerArtifact = successor;

  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);

  for (const row of [
    generation(generationId, owner, { artifactHash }, successor.image),
    generation(generationId, owner, { artifactHash: "f".repeat(64) }, image),
    generation(generationId, foreignOwner, { artifactHash }, image),
  ]) {
    value.rows[0] = row;
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  }
});

test("production qualification cannot replace a recorded metadata actor's base image", async () => {
  const artifactHash = "d".repeat(64);
  const row = generation(metadataId, metadataOwner, { artifactHash });
  row.boot_id = generationId;
  const value = fixture([row]);
  value.history.known.push({
    binding: { generation: row.id, runtimeId, containerId: row.container_id, artifactHash },
    publicKey: publicKey(metadataOwner),
  });
  value.operations[0].counts.foreign_source = 0;
  value.history.qualifiedWorkerArtifact = { artifactHash, image: `sha256:${"e".repeat(64)}` };

  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);

  value.rows[0] = generation(
    metadataId,
    metadataOwner,
    { artifactHash },
    value.history.qualifiedWorkerArtifact.image,
  );
  value.rows[0].boot_id = generationId;
  await assert.rejects(validateSharedControlV6History(value.client, value.history));
});

test("shared control history verifies both metadata and other owned retired fixtures without writes", async () => {
  const metadata = generation(metadataId, metadataOwner);
  metadata.boot_id = "66666666-6666-4666-8666-666666666666";
  const value = fixture([generation(), metadata]);
  value.history.known.push({
    binding: {
      generation: metadata.id,
      runtimeId: metadata.runtime_id,
      containerId: metadata.container_id,
      artifactHash: metadata.artifact_hash,
    },
    publicKey: publicKey(metadataOwner),
    evidence: "verified_maintained_completed_receipt",
  });
  value.operations[1].counts.foreign_source = 0;
  value.allocations[0].rows = [
    { server_id: sourceServerIds[1], units: 13 },
    { server_id: providerId, units: 6 },
  ];
  const before = structuredClone({
    rows: value.rows,
    allocations: value.allocations,
    operations: value.operations,
  });

  assert.equal(await validateSharedControlV6History(value.client, value.history), 2);
  assert.deepEqual(
    { rows: value.rows, allocations: value.allocations, operations: value.operations },
    before,
  );
});

test("shared control history excludes only the explicit currently owned generation", async () => {
  const current = generation(metadataId);
  current.state = "active";
  const value = fixture([generation(), current]);
  value.history.currentGeneration = current.id;
  value.history.expectedOperationCount -= 1;
  assert.equal(await validateSharedControlV6History(value.client, value.history), 1);
  const page = value.queries.find((query) => query.text.startsWith("SELECT id::text,"));
  assert.deepEqual(page.values, [current.id, null]);
  const exclusionReads = value.queries.filter(
    (query) =>
      query.text.includes("FROM pqe_control.generations") ||
      query.text.includes("jsonb_agg(to_jsonb(flags)"),
  );
  assert.ok(exclusionReads.every((query) => query.values[0] === current.id));
});

for (const state of ["active", "draining", "orphan", "fenced"]) {
  test(`shared control history refuses a pre-existing ${state} generation`, async () => {
    const value = fixture();
    value.rows[0].state = state;
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

for (const [name, change] of [
  [
    "missing trusted owner key",
    (value) => {
      delete value.history.sharedOwnerPublicKey;
    },
  ],
  [
    "foreign signing key",
    (value) => {
      value.rows[0] = generation(generationId, foreignOwner);
    },
  ],
  [
    "foreign runtime",
    (value) => {
      value.rows[0] = generation(generationId, owner, { runtimeId: "another-runtime" });
    },
  ],
  [
    "unqualified image",
    (value) => {
      value.rows[0] = generation(generationId, owner, {}, `sha256:${"f".repeat(64)}`);
    },
  ],
  [
    "tampered signed proof",
    (value) => {
      value.rows[0].fencing_evidence.proof += "x";
    },
  ],
  [
    "receipt binding substitution",
    (value) => {
      value.rows[0].fencing_evidence.containerId = "c".repeat(64);
    },
  ],
]) {
  test(`shared control history refuses ${name}`, async () => {
    const value = fixture();
    change(value);
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

test("shared control history requires every previously recorded metadata generation", async () => {
  const value = fixture([]);
  value.history.known.push({
    binding: {
      generation: metadataId,
      runtimeId,
      containerId: "a".repeat(64),
      artifactHash: "b".repeat(64),
    },
    publicKey: publicKey(metadataOwner),
    evidence: "verified_maintained_completed_receipt",
  });
  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_RETIRED_RECORDED_GENERATION_MISSING/u,
  );
});

test("shared control history rejects duplicate and oversized generation batches before lookup", async () => {
  for (const count of [2, 257]) {
    const value = fixture(historicalRows(count));
    value.generationPages.push(Array.from({ length: count }, () => generation()));
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
    assert.equal(
      value.queries.filter((query) => query.text.startsWith("SELECT id::text,")).length,
      1,
    );
    assert.equal(
      value.queries.some((query) => query.text.includes("FROM pqe_control.allocations")),
      false,
    );
  }
});

function historicalRows(count) {
  return Array.from({ length: count }, (_, index) =>
    generation(`${(index + 1).toString(16).padStart(8, "0")}-0000-4000-8000-000000000000`),
  );
}

test("shared control history validates more than 256 retained generations in bounded keyset pages", async () => {
  const value = fixture(historicalRows(257));
  const last = value.rows.at(-1);
  value.rows[value.rows.length - 1] = generation(last.id, metadataOwner);
  value.rows.at(-1).boot_id = metadataId;
  value.operations.at(-1).counts.foreign_source = 0;
  value.history.known.push({
    binding: {
      generation: last.id,
      runtimeId,
      containerId: last.container_id,
      artifactHash: last.artifact_hash,
    },
    publicKey: publicKey(metadataOwner),
    evidence: "verified_maintained_completed_receipt",
  });
  const before = structuredClone(value.rows);

  assert.equal(await validateSharedControlV6History(value.client, value.history), 257);
  assert.deepEqual(value.rows, before);

  const pages = value.queries.filter((query) => query.text.startsWith("SELECT id::text,"));
  assert.equal(pages.length, 5);
  assert.deepEqual(pages[0].values, [null, null]);
  assert.deepEqual(pages[1].values, [null, value.rows[63].id]);
  assert.ok(pages.every((query) => query.text.endsWith("ORDER BY id LIMIT 64")));
  assert.equal(
    value.queries.filter((query) => query.text.includes("FROM pqe_control.provider_identity"))
      .length,
    1,
  );
  const individualCounts = value.queries.filter((query) =>
    query.text.includes("AS foreign_source"),
  );
  assert.equal(individualCounts.length, 1);
  assert.deepEqual(individualCounts[0].values, [last.id]);
  assert.equal(
    value.queries.filter((query) => query.text.includes("jsonb_agg(to_jsonb(flags)")).length,
    value.rows.length,
  );
});

test("shared control history checks unsafe resource ownership in later pages", async () => {
  const value = fixture(historicalRows(257));
  value.operations.at(-1).counts.unsettled = 1;

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_UNSETTLED_OPERATION/u,
  );
});

test("shared control history rejects a malformed generation in a later page", async () => {
  const value = fixture(historicalRows(257));
  value.rows.at(-1).state = "orphan";

  await assert.rejects(validateSharedControlV6History(value.client, value.history));
});

for (const [name, pages] of [
  ["duplicate across pages", (rows) => [rows.slice(0, 64), [rows[63]]]],
  ["backward cursor", (rows) => [rows.slice(0, 64), [rows[0]]]],
  ["unordered page", (rows) => [[rows[1], rows[0]]]],
  ["oversized page", (rows) => [rows.slice(0, 65)]],
]) {
  test(`shared control history refuses ${name} before accepting the next page`, async () => {
    const value = fixture(historicalRows(65));
    value.generationPages.push(...pages(value.rows));

    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

test("shared control history fails closed at its finite 64-page scan bound", async () => {
  const value = fixture(historicalRows(4096));

  await assert.rejects(
    validateSharedControlV6History(value.client, value.history),
    /CONTROL_V6_HISTORY_PAGE_BOUND/u,
  );
  assert.equal(
    value.queries.filter((query) => query.text.startsWith("SELECT id::text,")).length,
    64,
  );
  assert.equal(
    value.queries.filter((query) => query.text.startsWith("SELECT id::text AS generation_id"))
      .length,
    64,
  );
  assert.equal(value.rows.length, 4096);
});

for (const [name, rows] of [
  ["missing source", [{ server_id: providerId, units: 6 }]],
  ["incorrect source units", [{ server_id: sourceServerIds[0], units: 12 }]],
  ["two source allocations", sourceServerIds.map((server_id) => ({ server_id, units: 13 }))],
  [
    "duplicate allocation IDs",
    [
      { server_id: sourceServerIds[0], units: 13 },
      { server_id: sourceServerIds[0], units: 13 },
    ],
  ],
  [
    "foreign server",
    [
      { server_id: sourceServerIds[0], units: 13 },
      { server_id: metadataId, units: 6 },
    ],
  ],
  [
    "incorrect provider units",
    [
      { server_id: sourceServerIds[0], units: 13 },
      { server_id: providerId, units: 5 },
    ],
  ],
]) {
  test(`shared control history refuses ${name}`, async () => {
    const value = fixture();
    value.allocations[0].rows = rows;
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

for (const key of ["unsettled", "unknown"]) {
  test(`shared control history retains ${key} ownership even with a valid retired fence`, async () => {
    const value = fixture();
    value.operations[0].counts[key] = 1;
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

for (const [name, change] of [
  [
    "missing boot identity",
    (value) => {
      value.rows[0].boot_id = null;
    },
  ],
  [
    "foreign source",
    (value) => {
      value.operations[0].counts.foreign_source = 1;
    },
  ],
  [
    "provider allocation",
    (value) => {
      value.allocations[0].rows.push({ server_id: providerId, units: 6 });
    },
  ],
]) {
  test(`recorded metadata history refuses ${name}`, async () => {
    const row = generation(metadataId, metadataOwner);
    row.boot_id = "66666666-6666-4666-8666-666666666666";
    const value = fixture([row]);
    value.history.known.push({
      binding: {
        generation: row.id,
        runtimeId: row.runtime_id,
        containerId: row.container_id,
        artifactHash: row.artifact_hash,
      },
      publicKey: publicKey(metadataOwner),
      evidence: "verified_maintained_completed_receipt",
    });
    value.operations[0].counts.foreign_source = 0;
    change(value);
    await assert.rejects(validateSharedControlV6History(value.client, value.history));
  });
}

for (const [artifactHash, image] of [
  [
    "0b8f22381b8450727f83ccd923f0a587c65088625a4af4ab6b7628e1c21cf901",
    "sha256:5f968510c7a5c3b61d0d616da80c429087b5a3a3c6ce32ab5b6053bfb92ccaed",
  ],
  [
    "5be1ba6749b76b75e5481ddab3cbc7d32bfc33a5896137ffc6547db1d92bbc78",
    "sha256:b9d3918d0b015e8d0612fd5bf4c5742256ab5710392c148ededf21cef74c8703",
  ],
  [
    "695d19349b447af6a15763febe09e50efae9d5e61c33be40d15fa1be474efdae",
    "sha256:03422da140ed89c7a08769d2886eb91c9db6a00b17a3ab8dccef4926b4de8ea0",
  ],
  [
    "71bde094aa3c8529f672098a0fe4cfc14070d1380b46c73cf72c1373137d5f73",
    "sha256:036c29e6f63bfcf6ff5a723cb7b98f986da14c30d4f6ac643d17e624c0456106",
  ],
  [
    "8ca2aa36a60c9a60ea40c326185f1745ad72b18180fefaecf1ae552b3855d714",
    "sha256:0568d249bf6cc881fabf3a72724fa360a36d41eacddc9f7c2da8ac477ea24207",
  ],
  [
    "ad6750d3c3a5852e030f90354d5f61b9c367ec367566c9221312cf1c33091eab",
    "sha256:7ee0e203536cd79c592b7879a64384a540e8ed00b98341521bf637750c979b12",
  ],
  [
    "f10541d336d6e0bed8cdaab538044de6f2223dfbb452fc403071d10ef7bbf582",
    "sha256:2af00cf36dedc31763f3f162cb978dff1c1ed748666bdb16602b99c1fffe4ec4",
  ],
  [
    "b5699f23c06a903da1a0ebc4db76644b36b677074a556ec0974a7df7c22e6aec",
    "sha256:ca307a9a033c8c768dd4831c149050ffe17e6b3f410083afb2da93250462346d",
  ],
  [
    "da20890da25968cd9ec9dbb4ece8ed11cdfd7c6a9e46ecb4a0420b3c8bc141aa",
    "sha256:5d03984da9e7ea7fb16e0e57156c54960cf95a71cddc39adeb0cae7733efd397",
  ],
  [
    "7ced1180ebbae6272004737e2349ee9da6adc33408dd91ed77f6d55b08fb3491",
    "sha256:7fe95f7a44ae826f0f6d597a93dd1fb2ad3c922e7e7311883c137b0582efe461",
  ],
  [
    "0c7718308f0d291a97e31de02e949ec87545f2e1ced41889bb0b4d929785ba83",
    "sha256:2858b7238379714c513de1446b816bd38bec5db81b8c56ec58bd24961424d8ae",
  ],
  [
    "b7d80fbee717a32697816c1cd73928cd0d783564eca0096e4d48280a50d4eba7",
    "sha256:b24c3e2980de3e5078409949413e588e829c39da6a095e87b13e92ffc70443f2",
  ],
  [
    "30180f39b07434083b122c969129061c57a8c6ea12bf4161efd74f57b33e0f3b",
    "sha256:5c6dc0e1cb00f6da36a8e8c77cfd19f48fcba841fff7e73c5c40219193ece159",
  ],
  [
    "0a22b22bc24dd5bdb3ca8416f882f141b08684fe6c5aabbac39be3ba7ae3e242",
    "sha256:fc79f8d990d41638c6b3c2308307f7a0f3793c49580cfa2b8e3a02c5c2a1eab2",
  ],
  [
    "76cf5a4e2a0ded0ad04d5a8f8217a58a2fe3a54d052ca9c1c22af3931332ecf7",
    "sha256:9108f257f569a5a6de2cc8d510a1fd7fe839cfd5f6d8a3d2bac46f7d4cce6ddf",
  ],
  [
    "ae5e7bf4549f9339cd456e5a29f5784170fa534320cdc1cde6f6b81298f0c9f8",
    "sha256:adaff16c8b3c3bc5c2e3c4b60dc0c3676aa86bc05cc440fa842e5541a51047e0",
  ],
  [
    "d73d70362a5e0e425a3ff410a96594feebc3c63f13519dc4e8af67f058cff051",
    "sha256:d3e5567cb5bd73db527a2a2b96a52c8d5607367c3d1efa110f350bad11d74b9e",
  ],
  [
    "00235c06498a75f6ae91d74b870b7cf661a37414571d821c48aa61c391ae6343",
    "sha256:29ad67d274e03c56c70a0fa70558acd7de89402ebbd75453bd98393c6aa6c7e5",
  ],
  [
    "af764a9cc9ce848467d13f87cea1d30e38d8e4b379d7034074550723d3ce7ab2",
    "sha256:fbe9869554c25663ed9b9fca9358e697e919a2fdc9b6b653a32c1947161c9175",
  ],
  [
    "0b1bb945d4c23822e521b0bad119af1846442867b8813468b8764fb61517f524",
    "sha256:cc14832827608c6e2508cd67421d724a6d0b51cb65aff5e75b94bc272bcddefc",
  ],
  [
    "13929858618f2696d871abd553da3ea81e7f5c387dff6a8a4e5418f2749809d8",
    "sha256:725355b8653f73b7498d98b4a9490abccb9306c0f3dda0acd3063e208d3a54e9",
  ],
  [
    "d7abac765bc77f1d65cd58a8b2bbc3a4f2ac59220b0c04c659f386aa4c6c49f1",
    "sha256:11dc99a8a22d497df19bd3e5822b86a1040412e01d4e6fe73857ae83b8e010ba",
  ],
  [
    "92fe3412c54f519ecf34be818f610cee7681c3a7cddd35d24dd1afb3b3fcd4aa",
    "sha256:8c0ce6520d78d2501f14c9b6d7be233d18a2cda55268f43a8aa6e9f8ae089bec",
  ],
  [
    "09f987875671afba06d609a44663b0eb8761ca199acaada4da7e1799d24a2253",
    "sha256:a8754a517f9bf48a9087e74126671a38f009f100714339eb79963d9059698f84",
  ],
]) {
  test(`retired worker requires its exact reviewed image and owner: ${artifactHash}`, async () => {
    const successor = { artifactHash: "d".repeat(64), image: `sha256:${"e".repeat(64)}` };
    const value = fixture([generation(generationId, owner, { artifactHash }, image)]);
    value.history.qualifiedWorkerArtifact = successor;

    assert.equal(await validateSharedControlV6History(value.client, value.history), 1);

    for (const row of [
      generation(generationId, owner, { artifactHash }, successor.image),
      generation(generationId, owner, { artifactHash: "f".repeat(64) }, image),
      generation(generationId, foreignOwner, { artifactHash }, image),
    ]) {
      value.rows[0] = row;
      await assert.rejects(validateSharedControlV6History(value.client, value.history));
    }
  });
}
