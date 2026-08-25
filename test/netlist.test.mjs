import test from "node:test";
import assert from "node:assert/strict";
import { circuitsInterface } from "../src/abi.mjs";
import { NETLIST, N_IN, N_OUT } from "../src/constants.mjs";
import { decodeNetlist, stepCircuit } from "../src/netlist.mjs";

test("locked netlist decodes to the intended resource counts", () => {
  const circuit = decodeNetlist(NETLIST, N_IN, N_OUT);
  assert.equal(circuit.bytes.length, 43);
  assert.equal(circuit.hash, "0x901efda00b84287da959d25c2eee2e1719a16d5faf2b839d1885b4639c5f7107");
  assert.equal(circuit.nandCount, 1);
  assert.equal(circuit.latchCount, 9);
  assert.equal(circuit.gateCount, 10);
  assert.equal(circuit.nState, 9);
  assert.equal(circuit.nOut, 8);
});

test("locked netlist produces the 16-state 8-bit Johnson sequence", () => {
  const circuit = decodeNetlist(NETLIST, N_IN, N_OUT);
  let state = new Uint8Array(circuit.nState);
  const outputs = [];
  for (let tick = 0; tick <= 16; tick += 1) {
    const stepped = stepCircuit(circuit, state);
    outputs.push([...stepped.outputs].join(""));
    state = stepped.newState;
  }
  assert.deepEqual(outputs, [
    "00000000",
    "10000000",
    "11000000",
    "11100000",
    "11110000",
    "11111000",
    "11111100",
    "11111110",
    "11111111",
    "01111111",
    "00111111",
    "00011111",
    "00001111",
    "00000111",
    "00000011",
    "00000001",
    "00000000"
  ]);
});

test("ABI encoding matches the independently derived unsigned calldata", () => {
  const actual = circuitsInterface.encodeFunctionData("tapeout", [NETLIST, N_IN, N_OUT]);
  const expected =
    "0x7bd3ac1d000000000000000000000000000000000000000000000000000000000000006000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000000008000000000000000000000000000000000000000000000000000000000000002b0100000a00000002000002010000030100000401000005010000060100000701000008010000090100000a000000000000000000000000000000000000000000";
  assert.equal(actual, expected);
});

test("decoder rejects malformed or unsupported netlists", () => {
  assert.throws(() => decodeNetlist("0x00", 0, 0), /truncated/);
  assert.throws(() => decodeNetlist("0x0200", 0, 0), /REF opcode/);
  assert.throws(() => decodeNetlist("0xff", 0, 0), /unknown opcode/);
  assert.throws(() => decodeNetlist("0x00000002000003", 0, 1), /future signal/);
});
