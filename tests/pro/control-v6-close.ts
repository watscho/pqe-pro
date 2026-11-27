import assert from "node:assert/strict";
import { z } from "zod";
import { AuthorityError } from "../../src/execution/application/authority-error.ts";
import type { CoordinationService } from "../../src/execution/application/coordination-service.ts";

const authorityStateSchema = z.strictObject({
  epoch: z.string().regex(/^[1-9][0-9]{0,18}$/u),
  owner: z.uuid().nullable(),
  active: z.boolean(),
});

/** Stop fixture renewal; a stale resign needs independent durable authority evidence. */
export async function closeRetiredFixtureAuthority(
  service: Pick<CoordinationService, "token" | "ready" | "close">,
  observe: () => Promise<unknown>,
) {
  const previous = service.token;

  try {
    await service.close();
  } catch (error) {
    if (
      !(error instanceof AuthorityError) ||
      error.disposition !== "not_started" ||
      error.code !== "STALE_AUTHORITY_EPOCH" ||
      previous === null
    ) {
      throw error;
    }

    assert.equal(service.ready, false);
    assert.equal(service.token, null);

    const current = authorityStateSchema.parse(await observe());
    const previousEpoch = BigInt(previous.epoch);
    const currentEpoch = BigInt(current.epoch);

    assert.ok(currentEpoch >= previousEpoch, "Durable authority epoch cannot regress");
    assert.ok(current.owner !== null || !current.active, "An active authority requires an owner");

    if (currentEpoch === previousEpoch) {
      assert.ok(
        current.owner === previous.owner || current.owner === null,
        "An owner cannot change without a successor epoch",
      );
      assert.equal(current.active, false, "The original authority must be durably inactive");
    }

    return Object.freeze({ disposition: "stale-verified" as const, previous, current });
  }

  assert.equal(service.ready, false);
  assert.equal(service.token, null);

  return Object.freeze({ disposition: "closed" as const });
}
