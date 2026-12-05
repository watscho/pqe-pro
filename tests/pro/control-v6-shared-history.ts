import assert from "node:assert/strict";
import type { Client } from "pg";
import { z } from "zod";
import { PublicRuntimeReceiptVerifier } from "../../src/execution/infrastructure/coordination/runtime-receipt.ts";
import { referenceNodeImage } from "./artifact-fixture.ts";
import { readSharedOperationFlags } from "./control-v6-operation-flags.ts";
import type { KnownControlV6Runtime } from "./control-v6-native-guards.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const bindingSchema = z.strictObject({
  generation: z.uuid(),
  runtimeId: z.string().min(1).max(128),
  containerId: digest,
  artifactHash: digest,
});
const receiptSchema = bindingSchema.extend({
  action: z.literal("fenced"),
  proof: z.string().min(1).max(4096),
});
const generationSchema = z.strictObject({
  id: z.uuid(),
  runtime_id: z.string().min(1).max(128),
  container_id: digest,
  artifact_hash: digest,
  state: z.literal("retired"),
  boot_id: z.uuid().nullable(),
  fencing_evidence: receiptSchema,
});
const allocationsSchema = z
  .array(z.strictObject({ server_id: z.uuid(), units: z.number().int().positive() }))
  .min(1)
  .max(2);
const operationCountsSchema = z.strictObject({
  unsettled: z.number().int().nonnegative(),
  foreign_source: z.number().int().nonnegative(),
  unknown: z.number().int().nonnegative(),
});
const qualifiedWorkerArtifactSchema = z.strictObject({
  artifactHash: digest,
  image: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
});
// Previously frozen worker image bindings remain verifiable after successor private packages.
const retainedWorkerArtifacts = Object.freeze([
  Object.freeze({
    artifactHash: "a659329d71ce7cc90c31bb84ec80d4749a557673140a7744e90589f136af00ca",
    image: "sha256:2d335918279c234d4ef1b789a88781fc2037f5b0f89a72061582863c331ce796",
  }),
  Object.freeze({
    artifactHash: "3e664b41c7e2a28b13abbde53fcc8d12a7c1b5398b4b52b3d473855dd5fe845b",
    image: "sha256:68102f7fb38957732865d7c9a767d2fb386391d8e4eb885742e439caacd20201",
  }),
  Object.freeze({
    artifactHash: "1d92a2edbdc4c284d1d4791165024df735e96aabc9ade6fdb9d6a19e208f3309",
    image: "sha256:965ecd56f5f3a20cad4f9a7fcf313db372ff6aa2ead9c12733a403f2c00448b2",
  }),
  Object.freeze({
    artifactHash: "2251c12a84a9bc3c6f50668f049d9f4aac7ed3436c85106c5aaf42f2b4f43e8e",
    image: "sha256:94ed4f055a4bb7e527a6c2b3ec31c2f36cd5582b8cfb3a344d921b1aecd3b765",
  }),
  Object.freeze({
    artifactHash: "fa8131cca6b8710a568edaaa4654985831c35f27bc8e0bd411b8bc2ce3d61e71",
    image: "sha256:e4433d1c9ab3fbcb2a291f63526df683ef0aa959c111511c058a49ae7529b10c",
  }),
  Object.freeze({
    artifactHash: "f259dd9d991467e4c576d14ddb38237dc3d773235731ca5796a42d106877b8f4",
    image: "sha256:8e3752d3b66f3547d4b2b1f423f89b01eb41646521f1fb6d37d9629765a95982",
  }),
  // Exact retained bindings from manifests 60a47bc1 and 4a36469a; history remains read-only.
  Object.freeze({
    artifactHash: "3cbf34446ff1ee7418b3fe439101d78b43c6af749d543facb3b786194bba7f85",
    image: "sha256:acdb7e5130ed4b64029e1c772d6be1529adbe80eaf20f2ee55a29fc7a46b7544",
  }),
  Object.freeze({
    artifactHash: "7f289bda6102003b22ddc991517e820973ce2d5176cd5db8a45f234ec2ac473b",
    image: "sha256:1f024c4fa4f24803a53b31b19f90bcd6ed88e4157f3934055e07ecb54182c6fc",
  }),
  // Exact rc8 worker bindings from retained passed builds; no new runtime admission.
  Object.freeze({
    artifactHash: "04879785a3ee96ff43143dfeac385fbb0f42db0e25bb64792382de23b40a95a3",
    image: "sha256:d3f4803bd1f629357b44fe4c01406c7f19971522ba4ef8225e7832ff217ddd99",
  }),
  Object.freeze({
    artifactHash: "0a8385d63726a69421816ce7eafc10a068e87c7e772f7bc9846557b1dabc7679",
    image: "sha256:f4aeaf614e64e3bc6c92087f9b9829e645cb41b7d00a351a17af2444170dcab9",
  }),
  Object.freeze({
    artifactHash: "0e19fa1c2efc7ae23865af3e230f8f18cbb49a87e6774631016d5def389c9cd9",
    image: "sha256:67d49a903652182a5ec603f01fe11f0bebb9ab41086ffc2869f1cd051306f386",
  }),
  Object.freeze({
    artifactHash: "ac9c482b0a6fb7426158e8514908fc61f353c2228de82c1712434e1f86808ac1",
    image: "sha256:0f383d3f37aec8585e7df5b26e81720722233f96439702079ea2810482f8b8a5",
  }),
  Object.freeze({
    artifactHash: "ede48efefd8014a7cb97bd179f9b1a07b189284bbe4a01d40d389046d36a93f3",
    image: "sha256:0fdb732288cb2b710554ea04025b456c47e86e2d77ae98a21ba5d6565074ce80",
  }),
  Object.freeze({
    artifactHash: "901dbcfcbffed7cc2418dae5a7b52dbdc966a3d23c730a97aa93dc34fbf9dfae",
    image: "sha256:56a56bd7a6362a7234c2d9e7e976b47082d55adc58c1df8b49d8c5b9f19a4bb3",
  }),
  Object.freeze({
    artifactHash: "745c95fb74bb0087a69c476af615f85a74548ba8ac55fe1d2c6390abc08824e8",
    image: "sha256:8758c39912a2d0602984e16ab1e9089530681eb1a905b1f355a80840f5fcd117",
  }),
  // Exact retained dual-build binding from manifest b4c763af; history remains read-only.
  Object.freeze({
    artifactHash: "de1b57212f2153868b8ad5e80c89fe890b8587878071e9b184063c9bfac79aa9",
    image: "sha256:c52aee14f5ca34afcadb903ca2808115b1c9a905faf48d0e9da4ea01da4c1778",
  }),
  // Exact retained dual-build binding from manifest efc97f94; no new runtime admission.
  Object.freeze({
    artifactHash: "6b2b573bc3b7ceee2c4edae779ea30f39883083177a22b3409dcb64dee21dea6",
    image: "sha256:ed6961d69bc4c142e7ff584982405378b10b68016f9c0b1a05bd11f57f3ead51",
  }),
  // Exact passed rc9 worker manifests; retained history only, never new runtime admission.
  Object.freeze({
    artifactHash: "0b8f22381b8450727f83ccd923f0a587c65088625a4af4ab6b7628e1c21cf901",
    image: "sha256:5f968510c7a5c3b61d0d616da80c429087b5a3a3c6ce32ab5b6053bfb92ccaed",
  }),
  Object.freeze({
    artifactHash: "5be1ba6749b76b75e5481ddab3cbc7d32bfc33a5896137ffc6547db1d92bbc78",
    image: "sha256:b9d3918d0b015e8d0612fd5bf4c5742256ab5710392c148ededf21cef74c8703",
  }),
  Object.freeze({
    artifactHash: "695d19349b447af6a15763febe09e50efae9d5e61c33be40d15fa1be474efdae",
    image: "sha256:03422da140ed89c7a08769d2886eb91c9db6a00b17a3ab8dccef4926b4de8ea0",
  }),
  Object.freeze({
    artifactHash: "71bde094aa3c8529f672098a0fe4cfc14070d1380b46c73cf72c1373137d5f73",
    image: "sha256:036c29e6f63bfcf6ff5a723cb7b98f986da14c30d4f6ac643d17e624c0456106",
  }),
  Object.freeze({
    artifactHash: "8ca2aa36a60c9a60ea40c326185f1745ad72b18180fefaecf1ae552b3855d714",
    image: "sha256:0568d249bf6cc881fabf3a72724fa360a36d41eacddc9f7c2da8ac477ea24207",
  }),
  Object.freeze({
    artifactHash: "ad6750d3c3a5852e030f90354d5f61b9c367ec367566c9221312cf1c33091eab",
    image: "sha256:7ee0e203536cd79c592b7879a64384a540e8ed00b98341521bf637750c979b12",
  }),
  Object.freeze({
    artifactHash: "f10541d336d6e0bed8cdaab538044de6f2223dfbb452fc403071d10ef7bbf582",
    image: "sha256:2af00cf36dedc31763f3f162cb978dff1c1ed748666bdb16602b99c1fffe4ec4",
  }),
  // Exact previously current binding from passed manifest 82b6f414; retained history only.
  Object.freeze({
    artifactHash: "b5699f23c06a903da1a0ebc4db76644b36b677074a556ec0974a7df7c22e6aec",
    image: "sha256:ca307a9a033c8c768dd4831c149050ffe17e6b3f410083afb2da93250462346d",
  }),
  // Exact predecessor from passed manifest 63284409; retained history only.
  Object.freeze({
    artifactHash: "da20890da25968cd9ec9dbb4ece8ed11cdfd7c6a9e46ecb4a0420b3c8bc141aa",
    image: "sha256:5d03984da9e7ea7fb16e0e57156c54960cf95a71cddc39adeb0cae7733efd397",
  }),
  // Exact reproduced predecessors 66f135ad, b0102b0b and 6d6d2298; retained history only.
  Object.freeze({
    artifactHash: "7ced1180ebbae6272004737e2349ee9da6adc33408dd91ed77f6d55b08fb3491",
    image: "sha256:7fe95f7a44ae826f0f6d597a93dd1fb2ad3c922e7e7311883c137b0582efe461",
  }),
  Object.freeze({
    artifactHash: "0c7718308f0d291a97e31de02e949ec87545f2e1ced41889bb0b4d929785ba83",
    image: "sha256:2858b7238379714c513de1446b816bd38bec5db81b8c56ec58bd24961424d8ae",
  }),
  Object.freeze({
    artifactHash: "b7d80fbee717a32697816c1cd73928cd0d783564eca0096e4d48280a50d4eba7",
    image: "sha256:b24c3e2980de3e5078409949413e588e829c39da6a095e87b13e92ffc70443f2",
  }),
  Object.freeze({
    artifactHash: "30180f39b07434083b122c969129061c57a8c6ea12bf4161efd74f57b33e0f3b",
    image: "sha256:5c6dc0e1cb00f6da36a8e8c77cfd19f48fcba841fff7e73c5c40219193ece159",
  }),
  // Exact reproduced predecessor 019788fa; verified retired history only.
  Object.freeze({
    artifactHash: "f438b6fd6ad5e43865e283cd080ebddf6d3366b680258937a43f6f1542715d33",
    image: "sha256:c02ad62591157199a8e0e4e561b71910fa4ef52ab06f1b4b4d0c3dfaef6ccc39",
  }),
  // Exact reproduced predecessor 58f314d9; verified retired history only.
  Object.freeze({
    artifactHash: "599bd528c681abee528a8f255321036dda2028dcc0436399aac312b39fd3c9a8",
    image: "sha256:c2e3166f0957783644677ca2200b89bf135b233565460b63e2038511e1e6fc62",
  }),
  // Exact reproduced manifest e89dfff3; verified retired history only.
  Object.freeze({
    artifactHash: "2a3e81be9186d6316706f851611dcb76b6f87fa87d5f411c5e18b2aed8f782e7",
    image: "sha256:3b06e1daa0e4f0919182b528a4146da021a9b85cef958b2fe1141ea65e43ab95",
  }),
  // Exact reproduced rc11 manifests 66a952a4, 99f7cc8f and d7fa4e96; retired history only.
  Object.freeze({
    artifactHash: "0a22b22bc24dd5bdb3ca8416f882f141b08684fe6c5aabbac39be3ba7ae3e242",
    image: "sha256:fc79f8d990d41638c6b3c2308307f7a0f3793c49580cfa2b8e3a02c5c2a1eab2",
  }),
  Object.freeze({
    artifactHash: "76cf5a4e2a0ded0ad04d5a8f8217a58a2fe3a54d052ca9c1c22af3931332ecf7",
    image: "sha256:9108f257f569a5a6de2cc8d510a1fd7fe839cfd5f6d8a3d2bac46f7d4cce6ddf",
  }),
  Object.freeze({
    artifactHash: "ae5e7bf4549f9339cd456e5a29f5784170fa534320cdc1cde6f6b81298f0c9f8",
    image: "sha256:adaff16c8b3c3bc5c2e3c4b60dc0c3676aa86bc05cc440fa842e5541a51047e0",
  }),
  // Exact current reproduced c9bd5ac4 binding survives the next qualified image selection.
  Object.freeze({
    artifactHash: "d73d70362a5e0e425a3ff410a96594feebc3c63f13519dc4e8af67f058cff051",
    image: "sha256:d3e5567cb5bd73db527a2a2b96a52c8d5607367c3d1efa110f350bad11d74b9e",
  }),
  // Current reproduced provider-observation build; preserve its exact read-only history binding.
  Object.freeze({
    artifactHash: "00235c06498a75f6ae91d74b870b7cf661a37414571d821c48aa61c391ae6343",
    image: "sha256:29ad67d274e03c56c70a0fa70558acd7de89402ebbd75453bd98393c6aa6c7e5",
  }),
  // Preserve the compact-metrics worker binding across future qualified image selections.
  Object.freeze({
    artifactHash: "af764a9cc9ce848467d13f87cea1d30e38d8e4b379d7034074550723d3ce7ab2",
    image: "sha256:fbe9869554c25663ed9b9fca9358e697e919a2fdc9b6b653a32c1947161c9175",
  }),
  // Exact independently reproduced rc11 builds; receipt signatures remain mandatory.
  Object.freeze({
    artifactHash: "0b1bb945d4c23822e521b0bad119af1846442867b8813468b8764fb61517f524",
    image: "sha256:cc14832827608c6e2508cd67421d724a6d0b51cb65aff5e75b94bc272bcddefc",
  }),
  Object.freeze({
    artifactHash: "13929858618f2696d871abd553da3ea81e7f5c387dff6a8a4e5418f2749809d8",
    image: "sha256:725355b8653f73b7498d98b4a9490abccb9306c0f3dda0acd3063e208d3a54e9",
  }),
  Object.freeze({
    artifactHash: "d7abac765bc77f1d65cd58a8b2bbc3a4f2ac59220b0c04c659f386aa4c6c49f1",
    image: "sha256:11dc99a8a22d497df19bd3e5822b86a1040412e01d4e6fe73857ae83b8e010ba",
  }),
  Object.freeze({
    artifactHash: "92fe3412c54f519ecf34be818f610cee7681c3a7cddd35d24dd1afb3b3fcd4aa",
    image: "sha256:8c0ce6520d78d2501f14c9b6d7be233d18a2cda55268f43a8aa6e9f8ae089bec",
  }),
  Object.freeze({
    artifactHash: "09f987875671afba06d609a44663b0eb8761ca199acaada4da7e1799d24a2253",
    image: "sha256:a8754a517f9bf48a9087e74126671a38f009f100714339eb79963d9059698f84",
  }),
  // Exact first rc12 build from manifest 6ed32441; its retired generations stay read-only history.
  Object.freeze({
    artifactHash: "6a48027c208e119a589d805b34f1d1195786b928b84a3da3c1f9b1d4b128b948",
    image: "sha256:854633251d762badba80e506657ed950db49ea9d3abbb4678e272d162721410f",
  }),
]);
const settledUnknownOperationSchema = z.strictObject({
  operation_id: z.string().min(1).max(256),
  phase: z.literal("settled"),
  unknown_remote_outcomes: z.number().int().positive(),
  resource_identity: z.strictObject({
    generation: z.uuid(),
    providerId: z.uuid(),
    operationId: digest,
    capacityScope: z.literal("local_and_remote"),
  }),
});
const settledProviderOperationSchema = z.strictObject({
  provider_id: z.uuid(),
  operation_id: digest,
  generation: z.uuid(),
  owner_generation: z.uuid(),
  owner_runtime: z.string().min(1).max(128),
  owner_container: digest,
  state: z.literal("settled"),
  outcome: z.enum(["ready", "cancelled", "rejected"]),
  revision: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  owner_state: z.literal("retired"),
});

async function verifySettledUnknownHistory(
  client: Pick<Client, "query">,
  generation: string,
  providerId: string,
  runtimeId: string,
  expectedCounter: number,
): Promise<void> {
  const operations = z
    .array(settledUnknownOperationSchema)
    .min(1)
    .max(128)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: "SELECT operation_id,phase,resource_identity,unknown_remote_outcomes FROM pqe_control.operations WHERE generation=$1 AND unknown_remote_outcomes>0 ORDER BY operation_id LIMIT 129",
          values: [generation],
        })
      ).rows,
    );
  assert.equal(
    new Set(operations.map((operation) => operation.operation_id)).size,
    operations.length,
  );
  assert.equal(
    new Set(operations.map((operation) => operation.resource_identity.operationId)).size,
    operations.length,
    "CONTROL_V6_HISTORY_DUPLICATE_REMOTE_IDENTITY",
  );
  assert.equal(
    operations.reduce((total, operation) => total + operation.unknown_remote_outcomes, 0),
    expectedCounter,
    "CONTROL_V6_HISTORY_UNKNOWN_COUNTER_PROOF_INCOMPLETE",
  );

  for (const operation of operations) {
    const identity = operation.resource_identity;
    assert.equal(identity.generation, generation, "CONTROL_V6_HISTORY_UNKNOWN_FOREIGN_GENERATION");
    assert.equal(identity.providerId, providerId, "CONTROL_V6_HISTORY_UNKNOWN_FOREIGN_PROVIDER");

    const provider = z
      .array(settledProviderOperationSchema)
      .length(1)
      .parse(
        (
          await client.query<Record<string, unknown>>({
            text: "SELECT p.provider_id::text,p.operation_id,p.generation::text,p.owner_generation::text,p.owner_runtime,p.owner_container,p.state,p.outcome,p.revision::text,g.state AS owner_state FROM pqe_control.provider_operations p JOIN pqe_control.provider_generations g ON g.id=p.owner_generation AND g.runtime_id=p.owner_runtime AND g.container_id=p.owner_container WHERE p.provider_id=$1 AND p.operation_id=$2 LIMIT 2",
            values: [providerId, identity.operationId],
          })
        ).rows,
      )[0];
    assert.ok(provider);
    assert.equal(provider.provider_id, providerId);
    assert.equal(provider.operation_id, identity.operationId);
    assert.equal(provider.generation, generation);
    assert.equal(provider.owner_runtime, runtimeId, "CONTROL_V6_HISTORY_UNKNOWN_FOREIGN_RUNTIME");
  }
}

export interface SharedControlV6History {
  readonly known: readonly KnownControlV6Runtime[];
  readonly expectedOperationCount: number;
  readonly runtimeId: string;
  readonly sourceServerIds: readonly string[];
  readonly sharedOwnerPublicKey?: string;
  readonly currentGeneration?: string;
  readonly qualifiedWorkerArtifact?: { readonly artifactHash: string; readonly image: string };
}

async function* historicalGenerationPages(
  client: Pick<Client, "query">,
  excluded: string | undefined,
) {
  let cursor: string | null = null;

  for (let page = 0; page < 64; page++) {
    const rows = z
      .array(generationSchema)
      .max(64)
      .parse(
        (
          await client.query<Record<string, unknown>>({
            text: "SELECT id::text,runtime_id,container_id,artifact_hash,state,boot_id::text,fencing_evidence FROM pqe_control.generations WHERE ($1::uuid IS NULL OR id<>$1) AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT 64",
            values: [excluded ?? null, cursor],
          })
        ).rows,
      );

    assert.equal(
      new Set(rows.map((row) => row.id)).size,
      rows.length,
      "CONTROL_V6_HISTORY_DUPLICATE_GENERATION",
    );

    for (const row of rows) {
      assert.ok(cursor === null || row.id > cursor, "CONTROL_V6_HISTORY_CURSOR_NOT_FORWARD");
      cursor = row.id;
    }

    if (rows.length > 0) {
      yield rows;
    }

    if (rows.length < 64) {
      return;
    }
  }

  throw new Error("CONTROL_V6_HISTORY_PAGE_BOUND");
}

/** Read-only eligibility for shared retired history; no mutation or qualification reuse. */
export async function validateSharedControlV6History(
  client: Pick<Client, "query">,
  history: SharedControlV6History,
): Promise<number> {
  const sourceServerIds = z.array(z.uuid()).length(2).parse(history.sourceServerIds);
  assert.equal(new Set(sourceServerIds).size, sourceServerIds.length);
  const qualifiedWorkerArtifact = qualifiedWorkerArtifactSchema
    .optional()
    .parse(history.qualifiedWorkerArtifact);

  // Bound aggregate cardinality before scanning the sparse operation flags.
  const generationCountRows = z
    .array(
      z.strictObject({
        count: z
          .number()
          .int()
          .nonnegative()
          .max(64 * 64),
      }),
    )
    .length(1)
    .parse(
      (
        await client.query<Record<string, unknown>>({
          text: "SELECT count(*)::integer AS count FROM pqe_control.generations WHERE ($1::uuid IS NULL OR id<>$1)",
          values: [history.currentGeneration ?? null],
        })
      ).rows,
    );
  const generationCount = generationCountRows[0];
  assert.ok(generationCount);

  const operationSnapshot = await readSharedOperationFlags(client, {
    generationCount: generationCount.count,
    operationCount: history.expectedOperationCount,
    ...(history.currentGeneration === undefined
      ? {}
      : { currentGeneration: history.currentGeneration }),
  });

  const operationFlags = operationSnapshot.flags;
  const unvalidatedGenerations = new Set(operationSnapshot.generationIds);
  let validated = 0;
  let providerId: string | undefined;
  const seenKnown = new Set<string>();

  for await (const rows of historicalGenerationPages(client, history.currentGeneration)) {
    if (providerId === undefined) {
      providerId = z
        .strictObject({ provider_id: z.uuid() })
        .parse(
          (
            await client.query<Record<string, unknown>>(
              "SELECT provider_id::text FROM pqe_control.provider_identity WHERE singleton",
            )
          ).rows[0],
        ).provider_id;
      assert.equal(sourceServerIds.includes(providerId), false);
    }

    for (const row of rows) {
      assert.equal(
        unvalidatedGenerations.delete(row.id),
        true,
        "CONTROL_V6_HISTORY_GENERATION_SET_CHANGED",
      );

      const binding = {
        generation: row.id,
        runtimeId: row.runtime_id,
        containerId: row.container_id,
        artifactHash: row.artifact_hash,
      };
      assert.equal(binding.runtimeId, history.runtimeId, "CONTROL_V6_HISTORY_FOREIGN_RUNTIME");
      const owned = history.known.find((expected) => expected.binding.generation === row.id);
      let publicKey = history.sharedOwnerPublicKey;

      if (owned) {
        assert.deepEqual(binding, owned.binding);
        assert.ok(row.boot_id, "CONTROL_V6_HISTORY_OWNED_BOOT_MISSING");
        publicKey = owned.publicKey;
        seenKnown.add(row.id);
      }

      assert.ok(publicKey, "CONTROL_V6_HISTORY_UNTRUSTED_RETIRED_GENERATION");
      let expectedImage = referenceNodeImage;

      const retained = retainedWorkerArtifacts.find(
        (artifact) => artifact.artifactHash === binding.artifactHash,
      );

      if (!owned && retained) {
        expectedImage = retained.image;
      }

      if (!owned && qualifiedWorkerArtifact?.artifactHash === binding.artifactHash) {
        if (retained) {
          assert.equal(qualifiedWorkerArtifact.image, retained.image);
        }

        expectedImage = qualifiedWorkerArtifact.image;
      }

      const verifier = new PublicRuntimeReceiptVerifier(
        publicKey,
        new Map([[binding.artifactHash, expectedImage]]),
      );
      assert.equal(
        await verifier.verify(row.fencing_evidence),
        true,
        "CONTROL_V6_HISTORY_FENCE_INVALID",
      );
      assert.deepEqual(
        {
          generation: row.fencing_evidence.generation,
          runtimeId: row.fencing_evidence.runtimeId,
          containerId: row.fencing_evidence.containerId,
          artifactHash: row.fencing_evidence.artifactHash,
        },
        binding,
        "CONTROL_V6_HISTORY_FENCE_BINDING_CHANGED",
      );

      const allocations = allocationsSchema.parse(
        (
          await client.query<Record<string, unknown>>({
            text: "SELECT server_id::text,units FROM pqe_control.allocations WHERE generation=$1 ORDER BY server_id",
            values: [row.id],
          })
        ).rows,
      );
      assert.equal(
        new Set(allocations.map((allocation) => allocation.server_id)).size,
        allocations.length,
        "CONTROL_V6_HISTORY_DUPLICATE_ALLOCATION",
      );
      const sources = allocations.filter((allocation) =>
        sourceServerIds.includes(allocation.server_id),
      );
      assert.equal(sources.length, 1, "CONTROL_V6_HISTORY_SOURCE_ALLOCATION");
      assert.equal(sources[0]?.units, 13, "CONTROL_V6_HISTORY_SOURCE_UNITS");

      for (const allocation of allocations.filter(
        (entry) => !sourceServerIds.includes(entry.server_id),
      )) {
        assert.equal(allocation.server_id, providerId, "CONTROL_V6_HISTORY_FOREIGN_ALLOCATION");
        assert.equal(allocation.units, 6, "CONTROL_V6_HISTORY_PROVIDER_UNITS");
      }

      if (owned) {
        assert.equal(allocations.length, 1, "CONTROL_V6_HISTORY_METADATA_PROVIDER_ALLOCATION");
      }

      const flagged = operationFlags.get(row.id);
      let operations: z.infer<typeof operationCountsSchema>;

      if (owned) {
        operations = operationCountsSchema.parse(
          (
            await client.query<Record<string, unknown>>({
              text: "SELECT count(*) FILTER(WHERE phase<>'settled')::integer AS unsettled,count(*) FILTER(WHERE source_id NOT LIKE 'v6.native.%' AND source_id NOT LIKE 'v7.native.%')::integer AS foreign_source,coalesce(sum(unknown_remote_outcomes),0)::integer AS unknown FROM pqe_control.operations WHERE generation=$1",
              values: [row.id],
            })
          ).rows[0],
        );
        assert.deepEqual(
          { unsettled: operations.unsettled, unknown: operations.unknown },
          { unsettled: flagged?.unsettled ?? 0, unknown: flagged?.unknown ?? 0 },
          "CONTROL_V6_HISTORY_OPERATION_FLAGS_CHANGED",
        );
      } else {
        operations = {
          unsettled: flagged?.unsettled ?? 0,
          unknown: flagged?.unknown ?? 0,
          foreign_source: 0,
        };
      }

      assert.equal(operations.unsettled, 0, "CONTROL_V6_HISTORY_UNSETTLED_OPERATION");

      if (owned) {
        assert.equal(operations.unknown, 0, "CONTROL_V6_HISTORY_METADATA_UNKNOWN_OUTCOME");
        assert.equal(operations.foreign_source, 0, "CONTROL_V6_HISTORY_METADATA_FOREIGN_SOURCE");
      } else if (operations.unknown > 0) {
        assert.ok(
          allocations.some((allocation) => allocation.server_id === providerId),
          "CONTROL_V6_HISTORY_UNKNOWN_PROVIDER_BUDGET_MISSING",
        );

        await verifySettledUnknownHistory(
          client,
          row.id,
          providerId,
          history.runtimeId,
          operations.unknown,
        );
      }

      operationFlags.delete(row.id);
      validated++;
    }
  }

  for (const expected of history.known) {
    assert.ok(
      seenKnown.has(expected.binding.generation),
      "CONTROL_V6_RETIRED_RECORDED_GENERATION_MISSING",
    );
  }

  assert.equal(operationFlags.size, 0, "CONTROL_V6_HISTORY_UNMATCHED_OPERATION_FLAGS");
  assert.equal(validated, generationCount.count, "CONTROL_V6_HISTORY_GENERATION_COUNT");
  assert.equal(unvalidatedGenerations.size, 0, "CONTROL_V6_HISTORY_GENERATION_SET_CHANGED");

  return validated;
}
