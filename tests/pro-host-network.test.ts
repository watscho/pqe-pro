import assert from "node:assert/strict";
import test from "node:test";
import { parseInterfaceAddresses, unsettledInterfaces } from "./pro/host-network.ts";

const table = `00000000000000000000000000000001 01 80 10 80       lo
fe80000000000000021248fffe8a1b2c 02 40 20 80     eth0
fe80000000000000b0a1c2fffed3e4f5 07 40 20 c0 vethaaaaaaa
fe800000000000001c2d3efffe4f5a6b 09 40 20 80 vethbbbbbbb
`;

void test("the interface table yields names, scopes and flags", () => {
  assert.deepEqual(parseInterfaceAddresses(table), [
    { name: "lo", scope: 0x10, flags: 0x80 },
    { name: "eth0", scope: 0x20, flags: 0x80 },
    { name: "vethaaaaaaa", scope: 0x20, flags: 0xc0 },
    { name: "vethbbbbbbb", scope: 0x20, flags: 0x80 },
  ]);
  assert.deepEqual(parseInterfaceAddresses(""), []);
  assert.throws(() => parseInterfaceAddresses("fe80 07 40"), /INVALID_INTERFACE_ADDRESS_TABLE/u);
});

void test("a tentative address and a link without its address are unsettled", () => {
  const addresses = parseInterfaceAddresses(table);
  assert.deepEqual(unsettledInterfaces(addresses, ["vethaaaaaaa", "vethbbbbbbb"]), ["vethaaaaaaa"]);
  assert.deepEqual(unsettledInterfaces(addresses, ["vethbbbbbbb", "vethccccccc"]), [
    "vethaaaaaaa",
    "vethccccccc",
  ]);
  assert.deepEqual(
    unsettledInterfaces(
      addresses.filter((address) => address.name !== "vethaaaaaaa"),
      ["vethbbbbbbb"],
    ),
    [],
  );
});
