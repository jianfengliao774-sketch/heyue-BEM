import { getBytes, hexlify, keccak256 } from "ethers";

export const OPCODE = Object.freeze({ NAND: 0, LATCH: 1, REF: 2 });

export function decodeNetlist(value, nIn, nOut) {
  if (!Number.isSafeInteger(nIn) || nIn < 0) throw new Error("nIn must be a non-negative integer");
  if (!Number.isSafeInteger(nOut) || nOut < 0) throw new Error("nOut must be a non-negative integer");

  const bytes = getBytes(value);
  let position = 0;
  let nextSignal = 2 + nIn;
  let nandCount = 0;
  let latchCount = 0;
  const elements = [];

  const requireBytes = (count) => {
    if (position + count > bytes.length) {
      throw new Error(`truncated netlist at byte ${position}`);
    }
  };
  const readU24 = () => {
    requireBytes(3);
    return (bytes[position++] << 16) | (bytes[position++] << 8) | bytes[position++];
  };

  while (position < bytes.length) {
    const at = position;
    const op = bytes[position++];
    if (op === OPCODE.NAND) {
      const a = readU24();
      const b = readU24();
      if (a >= nextSignal || b >= nextSignal) {
        throw new Error(`NAND at byte ${at} references a future signal (a=${a}, b=${b})`);
      }
      elements.push({ op, at, a, b, out: nextSignal++ });
      nandCount += 1;
    } else if (op === OPCODE.LATCH) {
      const d = readU24();
      elements.push({ op, at, d, out: nextSignal++, stateIndex: latchCount++ });
    } else if (op === OPCODE.REF) {
      throw new Error(`REF opcode at byte ${at} is intentionally unsupported by this locked tool`);
    } else {
      throw new Error(`unknown opcode 0x${op.toString(16).padStart(2, "0")} at byte ${at}`);
    }
  }

  for (const element of elements) {
    if (element.op === OPCODE.LATCH && element.d >= nextSignal) {
      throw new Error(`LATCH at byte ${element.at} references missing signal ${element.d}`);
    }
  }
  if (nOut > nextSignal - 2 - nIn) {
    throw new Error(`nOut=${nOut} exceeds the ${nextSignal - 2 - nIn} produced signals`);
  }

  return Object.freeze({
    bytes,
    hex: hexlify(bytes),
    hash: keccak256(bytes),
    nIn,
    nOut,
    nSignals: nextSignal,
    nState: latchCount,
    nandCount,
    latchCount,
    gateCount: nandCount + latchCount,
    elements: Object.freeze(elements)
  });
}

export function stepCircuit(circuit, state, inputs = new Uint8Array(circuit.nIn)) {
  if (state.length !== circuit.nState) {
    throw new Error(`state must contain ${circuit.nState} bits`);
  }
  if (inputs.length !== circuit.nIn) {
    throw new Error(`inputs must contain ${circuit.nIn} bits`);
  }

  const signals = new Uint8Array(circuit.nSignals);
  const newState = new Uint8Array(circuit.nState);
  signals[0] = 0;
  signals[1] = 1;
  for (let i = 0; i < circuit.nIn; i += 1) signals[2 + i] = inputs[i] ? 1 : 0;

  for (const element of circuit.elements) {
    if (element.op === OPCODE.NAND) {
      signals[element.out] = signals[element.a] && signals[element.b] ? 0 : 1;
    } else {
      signals[element.out] = state[element.stateIndex] ? 1 : 0;
    }
  }
  for (const element of circuit.elements) {
    if (element.op === OPCODE.LATCH) newState[element.stateIndex] = signals[element.d];
  }

  return {
    newState,
    outputs: signals.slice(circuit.nSignals - circuit.nOut),
    signals
  };
}
