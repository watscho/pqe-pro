import { readdir, readFile } from "node:fs/promises";
import { setTimeout } from "node:timers/promises";

const settleDeadlineMs = 10000;
const tentativeFlag = 0x40;
const linkLocalScope = 0x20;
const noAddressMode = "1";

export interface InterfaceAddress {
  readonly name: string;
  readonly scope: number;
  readonly flags: number;
}

/** The kernel's `/proc/net/if_inet6`: address, index, prefix, scope and flags in hex, then the name. */
export function parseInterfaceAddresses(text: string): readonly InterfaceAddress[] {
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => {
      const fields = line.trim().split(/\s+/u);
      const [, , , scope, flags, name] = fields;
      if (fields.length !== 6 || !scope || !flags || !name) {
        throw new Error("INVALID_INTERFACE_ADDRESS_TABLE");
      }
      return { name, scope: Number.parseInt(scope, 16), flags: Number.parseInt(flags, 16) };
    });
}

/** Interfaces whose IPv6 address the kernel has still to assign or to finish checking. */
export function unsettledInterfaces(
  addresses: readonly InterfaceAddress[],
  expectingAddress: readonly string[],
): readonly string[] {
  const tentative = addresses
    .filter((address) => address.flags & tentativeFlag)
    .map((address) => address.name);
  const missing = expectingAddress.filter(
    (name) =>
      !addresses.some((address) => address.name === name && address.scope === linkLocalScope),
  );
  return [...new Set([...tentative, ...missing])].sort();
}

async function setting(path: string): Promise<string> {
  // The interface can disappear between the listing and this read; it then expects no address.
  return (await readFile(path, "utf8").catch(() => "")).trim();
}

/** Container links that are up and receive an automatic IPv6 address. */
async function linksExpectingAddress(): Promise<readonly string[]> {
  const names = (await readdir("/sys/class/net")).filter((name) => name.startsWith("veth"));
  const expecting = await Promise.all(
    names.map(async (name) => {
      const [state, disabled, mode] = await Promise.all([
        setting(`/sys/class/net/${name}/operstate`),
        setting(`/proc/sys/net/ipv6/conf/${name}/disable_ipv6`),
        setting(`/proc/sys/net/ipv6/conf/${name}/addr_gen_mode`),
      ]);
      return state === "up" && disabled === "0" && mode !== noAddressMode ? [name] : [];
    }),
  );
  return expecting.flat();
}

/**
 * Chrome aborts its open requests with ERR_NETWORK_CHANGED whenever a host address changes. Docker
 * adds a host link for each started container, and the kernel gives that link an IPv6 address only
 * after a duplicate check of one to two seconds. Wait for every pending address before a browser
 * starts, so that a container started earlier cannot interrupt the page under test.
 */
export async function hostNetworkSettled(): Promise<void> {
  if (process.platform !== "linux") {
    return;
  }
  const deadline = performance.now() + settleDeadlineMs;
  for (;;) {
    const expecting = await linksExpectingAddress();
    const pending = unsettledInterfaces(
      parseInterfaceAddresses(await setting("/proc/net/if_inet6")),
      expecting,
    );
    if (!pending.length) {
      return;
    }
    if (performance.now() >= deadline) {
      throw new Error(`HOST_NETWORK_NOT_SETTLED: ${pending.join(", ")}`);
    }
    await setTimeout(50);
  }
}
