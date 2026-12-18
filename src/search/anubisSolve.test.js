import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { solveAnubis } from "./anubisSolve.js";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const slow = (data, zeros) => {
  const z = "0".repeat(zeros);
  for (let n = 0; ; n++) if (sha(data + n).startsWith(z)) return n;
};

// lengths around the block edges: the tail takes one block or two
test("finds the same nonce and hash as crypto for every input length", async () => {
  for (const len of [0, 1, 10, 40, 47, 48, 50, 54, 55, 56, 63, 64, 65, 100, 119, 128, 129]) {
    const data = sha(`seed${len}`).repeat(3).slice(0, len);
    const { nonce, hash } = await solveAnubis(data, 3);
    expect(nonce).toBe(slow(data, 3));
    expect(hash).toBe(sha(data + nonce));
  }
});

test("a difficulty-4 challenge of real size is solved and verifies", async () => {
  const data = sha("a").repeat(2);
  const { nonce, hash } = await solveAnubis(data, 4);
  expect(hash).toBe(sha(data + nonce));
  expect(hash.startsWith("0000")).toBe(true);
});

test("yields to the event loop while it works", async () => {
  let ticks = 0;
  const timer = setInterval(() => ticks++, 1);
  await solveAnubis(sha("b").repeat(2), 5);
  clearInterval(timer);
  expect(ticks).toBeGreaterThan(0);
});

test("gives up past the nonce limit and rejects a bad difficulty", async () => {
  await expect(solveAnubis("x", 8, 1000)).rejects.toThrow("unsolved");
  await expect(solveAnubis("x", 0)).rejects.toThrow("difficulty");
});
