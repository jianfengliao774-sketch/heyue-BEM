import { Interface } from "ethers";

export const circuitsInterface = new Interface([
  "function name() view returns (string)",
  "function symbol() view returns (string)",
  "function transistors() view returns (address)",
  "function factory() view returns (address)",
  "function nextId() view returns (uint256)",
  "function tapeout(bytes nl,uint32 nIn,uint32 nOut) returns (uint256 circuitId)",
  "function circuitInfo(uint256 circuitId) view returns (uint32 nIn,uint32 nOut,uint32 nState,uint32 gateCount)",
  "function netlist(uint256 circuitId) view returns (bytes nl)",
  "function ownerOf(uint256 tokenId) view returns (address)",
  "event TapedOut(uint256 indexed circuitId,address indexed author,uint32 gateCount,uint32 nState)"
]);

export const transistorsInterface = new Interface([
  "function balanceOf(address account,uint256 id) view returns (uint256)",
  "function mintPrice() view returns (uint256)",
  "function protocolFee() view returns (uint256)",
  "function minted() view returns (uint256)",
  "function supplyCap() view returns (uint256)",
  "function NAND() view returns (uint256)",
  "function LATCH() view returns (uint256)"
]);

export const factoryInterface = new Interface([
  "function isCPU(address cpu) view returns (bool)",
  "function isSealed() view returns (bool)",
  "function owner() view returns (address)",
  "function circuitBeacon() view returns (address)",
  "function transistorBeacon() view returns (address)"
]);

export const beaconInterface = new Interface([
  "function implementation() view returns (address)"
]);

export const miningInterface = new Interface([
  "function processorMultiplier(address cpu) view returns (uint256)",
  "function designCommitment(address designer,address circuits,bytes32 netlistHash,bytes32 salt) pure returns (bytes32)",
  "function commitDesign(address circuits,bytes32 commitment)",
  "function isSealed() view returns (bool)",
  "function owner() view returns (address)"
]);
