import { createHash, createHmac, pbkdf2, randomBytes, timingSafeEqual } from "node:crypto";
import { promisify } from "node:util";

const derive = promisify(pbkdf2);
const serverFirst =
  /^r=([\x21-\x2b\x2d-\x7e]{1,512}),s=([A-Za-z0-9+/]{4,256}={0,2}),i=([0-9]{4,7})$/u;
/** RFC 7677 asks for at least 4,096 rounds; the server chooses, so the work has an upper bound too. */
const rounds = Object.freeze({ least: 4096, most: 1_000_000 });

interface DerivedKeys {
  readonly salt: string;
  readonly iterations: number;
  readonly salted: Promise<Buffer>;
}
export interface ScramProof {
  readonly final: string;
  /** True only if the server also knows the password. */
  confirms(serverFinal: string): boolean;
}

/**
 * SCRAM-SHA-256 for one account. The derived key stays in memory, because deriving it costs more
 * than the rest of a new connection. Name and password are printable ASCII, which SASLprep keeps.
 */
export class ScramAccount {
  readonly #name: string;
  readonly #password: string;
  #keys: DerivedKeys | undefined;

  constructor(user: string, password: string) {
    this.#name = user.replaceAll("=", "=3D").replaceAll(",", "=2C");
    this.#password = password;
  }

  begin(nonce = randomBytes(24).toString("base64")): Readonly<{
    first: string;
    prove(answer: string): Promise<ScramProof | undefined>;
  }> {
    const bare = `n=${this.#name},r=${nonce}`;
    return {
      first: `n,,${bare}`,
      prove: async (answer) => {
        const [, combined = "", salt = "", count = ""] = serverFirst.exec(answer) ?? [];
        const iterations = Number(count);
        if (
          combined.length <= nonce.length ||
          !combined.startsWith(nonce) ||
          iterations < rounds.least ||
          iterations > rounds.most
        ) {
          return undefined;
        }
        const salted = await this.#salted(salt, iterations);
        const clientKey = hmac(salted, "Client Key");
        const withoutProof = `c=biws,r=${combined}`;
        const signed = `${bare},${answer},${withoutProof}`;
        const signature = hmac(createHash("sha256").update(clientKey).digest(), signed);
        const proof = Buffer.from(clientKey.map((byte, index) => byte ^ (signature[index] ?? 0)));
        const expected = hmac(hmac(salted, "Server Key"), signed);
        return {
          final: `${withoutProof},p=${proof.toString("base64")}`,
          confirms: (serverFinal) => {
            const actual = Buffer.from(serverFinal.replace(/^v=/u, ""), "base64");
            return (
              serverFinal.startsWith("v=") &&
              actual.length === expected.length &&
              timingSafeEqual(actual, expected)
            );
          },
        };
      },
    };
  }

  async #salted(salt: string, iterations: number): Promise<Buffer> {
    if (this.#keys?.salt !== salt || this.#keys.iterations !== iterations) {
      this.#keys = {
        salt,
        iterations,
        salted: derive(this.#password, Buffer.from(salt, "base64"), iterations, 32, "sha256"),
      };
    }
    return await this.#keys.salted;
  }
}

function hmac(key: Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}
