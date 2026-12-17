import assert from "node:assert/strict";
import { describe, it } from "node:test";

// Read lazily on first lookup, so setting it here reaches lib/users.ts.
process.env.APP_USERS = JSON.stringify([
  {
    username: "amar",
    passwordHash: "scrypt:00:11",
    phoneNumber: "+12064523433",
    label: "Amar",
    extraNumbers: ["+18722784999", "+17207832385", "+12068956963", "+12064523433", "not-a-number"],
  },
  { username: "prateek", passwordHash: "scrypt:00:22", phoneNumber: "+18722784999", label: "Prateek" },
  { username: "riya", passwordHash: "scrypt:00:33", phoneNumber: "+15550001111", label: "Riya" },
]);

import { findUserByUsername, findUserForIncoming, withLine } from "@/lib/users";

describe("several numbers on one login", () => {
  it("lists the main number first, then valid, distinct extra numbers", () => {
    const amar = findUserByUsername("amar")!;
    assert.deepEqual(amar.lines, ["+12064523433", "+18722784999", "+17207832385", "+12068956963"]);
    assert.deepEqual(findUserByUsername("riya")!.lines, ["+15550001111"]);
  });

  it("switches onto one of the user's own numbers", () => {
    const amar = findUserByUsername("amar")!;
    assert.equal(withLine(amar, "+17207832385").phoneNumber, "+17207832385");
    assert.equal(withLine(amar, " +12068956963 ").phoneNumber, "+12068956963");
  });

  it("never lets a login borrow a number that isn't its own", () => {
    const riya = findUserByUsername("riya")!;
    assert.equal(withLine(riya, "+12064523433").phoneNumber, "+15550001111");
    assert.equal(withLine(riya, 12345).phoneNumber, "+15550001111");
    assert.equal(withLine(riya, undefined).phoneNumber, "+15550001111");
  });

  it("rings only the person who holds a number as an extra, on that line", () => {
    const toPrateeksNumber = findUserForIncoming("+18722784999")!;
    assert.equal(toPrateeksNumber.username, "amar");
    assert.equal(toPrateeksNumber.phoneNumber, "+18722784999");

    const toAmarsOwn = findUserForIncoming("+12064523433")!;
    assert.equal(toAmarsOwn.username, "amar");
    assert.equal(toAmarsOwn.phoneNumber, "+12064523433");
  });

  it("leaves everyone else's numbers with them", () => {
    assert.equal(findUserForIncoming("+15550001111")?.username, "riya");
    assert.equal(findUserForIncoming("+19999999999"), undefined);
  });
});
