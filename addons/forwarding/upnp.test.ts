import assert from "node:assert/strict";
import { test } from "node:test";
import { isPrivate } from "./upnp.ts";

test("an address nobody outside can reach is refused", () => {
  for (const ip of ["10.0.0.2", "192.168.1.1", "172.16.0.1", "172.31.9.9", "100.64.0.1", "100.127.1.1", "169.254.1.1", "0.0.0.0", "", "::1"]) assert(isPrivate(ip), ip);
  for (const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "100.63.0.1", "11.0.0.1"]) assert(!isPrivate(ip), ip);
});
