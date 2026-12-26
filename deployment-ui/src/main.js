import {
  BrowserProvider,
  Contract,
  ContractFactory,
  ZeroAddress,
  getAddress,
  isAddress,
  formatEther
} from "ethers";

const CHAIN_ID = 505n;
const CHAIN_HEX = "0x1f9";
const RPC_URL = "https://rpc.dotone.online";
const EXPLORER_URL = "https://dotscan.one";
const STORAGE_KEY = "toman-dotone-deployment-v6";
const MARKET_ADDRESS_FIELDS = {
  factory: "dotOneV3Factory",
  positionManager: "dotOneV3PositionManager",
  swapRouter: "dotOneV3SwapRouter"
};
const FACTORY_ABI = ["function feeAmountTickSpacing(uint24 fee) view returns (int24)"];
const PERIPHERY_ABI = [
  "function factory() view returns (address)",
  "function WETH9() view returns (address)"
];
const ZERO = ZeroAddress;

const $ = (id) => document.getElementById(id);
const roleFields = {
  reserveAttestor: "reserveAttestor",
  reserveAttestor2: "reserveAttestor2",
  reserveAttestor3: "reserveAttestor3",
  reserveAttestor4: "reserveAttestor4",
  reserveAttestor5: "reserveAttestor5",
  issuerOperator: "issuerOperator",
  redemptionOperator: "redemptionOperator",
  redemptionSigner2: "redemptionSigner2",
  redemptionSigner3: "redemptionSigner3",
  redemptionSigner4: "redemptionSigner4",
  redemptionSigner5: "redemptionSigner5",
  identityAttestor: "identityAttestor",
  emergencySigner1: "emergencySigner1",
  emergencySigner2: "emergencySigner2",
  emergencySigner3: "emergencySigner3",
  emergencySigner4: "emergencySigner4",
  emergencySigner5: "emergencySigner5"
};

let provider;
let signer;
let deployer;
let busy = false;
let artifacts = {};
let legacyDeploymentStateDetected = false;
let state = loadState();

function loadState() {
  const current = localStorage.getItem(STORAGE_KEY);
  if (current) {
    try {
      const parsed = JSON.parse(current);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
    } catch {
      // A corrupted deployment record is a hard stop, not permission to start over.
    }
    legacyDeploymentStateDetected = true;
    return {};
  }

  // v6 adds quorum-backed, timestamp-bound reserve attestations. Never ignore an older
  // deployment record: an earlier single-attestor ReserveRegistry cannot be upgraded in place.
  for (const legacyKey of ["toman-dotone-deployment-v5", "toman-dotone-deployment-v4", "toman-dotone-deployment-v3", "toman-dotone-deployment-v2"]) {
    const legacy = localStorage.getItem(legacyKey);
    if (!legacy) continue;
    try {
      const previous = JSON.parse(legacy);
      const hasContracts = previous?.addresses && Object.keys(previous.addresses).length > 0;
      const hasPending = Array.isArray(previous?.pendingTransactions) && previous.pendingTransactions.length > 0;
      if (hasContracts || hasPending) legacyDeploymentStateDetected = true;
    } catch {
      legacyDeploymentStateDetected = true;
    }
  }
  return {};
}

function persist() {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  renderAddresses();
  $("exportBtn").disabled = !state.addresses || Object.keys(state.addresses).length === 0;
}

function log(message) {
  const el = $("log");
  el.textContent += (el.textContent ? "\n" : "") + message;
  el.scrollTop = el.scrollHeight;
}

function setBusy(value) {
  busy = value;
  for (const id of ["connectBtn", "networkBtn", "preflightBtn", "deployBtn", "configureBtn", "verifyBtn"]) {
    $(id).disabled = value || (id === "deployBtn" && !provider) ||
      ((id === "configureBtn" || id === "verifyBtn") && (!state.addresses || Object.keys(state.addresses).length === 0));
  }
  $("exportBtn").disabled = value || !state.addresses || Object.keys(state.addresses).length === 0;
}

function requireAck() {
  if (!$("ack").checked) throw new Error("Confirm the mainnet warning before continuing.");
}

function normalizeAddress(value, label) {
  if (!isAddress(value)) throw new Error(label + " is not a valid EVM address.");
  const address = getAddress(value);
  if (address === ZERO) throw new Error(label + " cannot be the zero address.");
  return address;
}

function readRoles() {
  const roles = {};
  for (const [key, id] of Object.entries(roleFields)) {
    roles[key] = normalizeAddress($(id).value.trim(), id.toUpperCase());
  }
  const lower = Object.values(roles).map((a) => a.toLowerCase());
  if (new Set(lower).size !== lower.length) throw new Error("All seventeen operational and threshold-signer addresses must be different.");
  for (const address of Object.values(roles)) {
    if (address.toLowerCase() === deployer.toLowerCase()) {
      throw new Error("The deployer wallet cannot also hold an operational role.");
    }
  }
  return roles;
}

function readMarketContracts(roles = {}) {
  const contracts = {};
  for (const [key, id] of Object.entries(MARKET_ADDRESS_FIELDS)) {
    contracts[key] = normalizeAddress($(id).value.trim(), id.toUpperCase());
  }
  const all = [...Object.values(contracts), ...Object.values(roles)].map((x) => x.toLowerCase());
  if (new Set(all).size !== all.length) {
    throw new Error("DotOne V3 contracts must have addresses distinct from TOMAN role and signer wallets.");
  }
  if (Object.values(contracts).some((address) => address.toLowerCase() === deployer.toLowerCase())) {
    throw new Error("The deployment wallet cannot be one of the external DotOne V3 contracts.");
  }
  return contracts;
}

async function validateMarketContracts(contracts) {
  const entries = [
    ["factory", contracts.factory],
    ["position manager", contracts.positionManager],
    ["swap router", contracts.swapRouter]
  ];
  for (const [label, address] of entries) {
    const code = await provider.getCode(address);
    if (!code || code === "0x") throw new Error("Official DotOne V3 " + label + " has no runtime code at " + address + ".");
  }

  const factory = new Contract(contracts.factory, FACTORY_ABI, provider);
  const positionManager = new Contract(contracts.positionManager, PERIPHERY_ABI, provider);
  const swapRouter = new Contract(contracts.swapRouter, PERIPHERY_ABI, provider);
  const managerFactory = getAddress(await positionManager.factory());
  const routerFactory = getAddress(await swapRouter.factory());
  if (managerFactory !== contracts.factory || routerFactory !== contracts.factory) {
    throw new Error("DotOne V3 PositionManager and SwapRouter must both reference the configured V3 factory.");
  }

  const managerWrappedNative = getAddress(await positionManager.WETH9());
  const routerWrappedNative = getAddress(await swapRouter.WETH9());
  if (managerWrappedNative === ZERO || routerWrappedNative !== managerWrappedNative) {
    throw new Error("DotOne V3 PositionManager and SwapRouter must use the same non-zero WETH9/WDOTO wrapper address.");
  }
  const wrapperCode = await provider.getCode(managerWrappedNative);
  if (!wrapperCode || wrapperCode === "0x") {
    throw new Error("The official DotOne V3 wrapped-native token returned by WETH9() has no runtime code.");
  }
  if ([...Object.values(contracts), ...Object.values(state.roles || {})].some((address) =>
    address.toLowerCase() === managerWrappedNative.toLowerCase()
  )) {
    throw new Error("The V3 wrapped-native token address must not be reused as a role wallet or periphery contract.");
  }

  const feeTiers = [500, 3000, 10000];
  const feeInfo = [];
  for (const fee of feeTiers) {
    const spacing = await factory.feeAmountTickSpacing(fee);
    if (spacing <= 0n) throw new Error("Configured DotOne V3 factory does not enable expected fee tier " + fee + ".");
    feeInfo.push({ fee, tickSpacing: Number(spacing) });
  }
  return { feeInfo, managerFactory, routerFactory, wrappedNativeToken: managerWrappedNative };
}

async function ensureWallet() {
  if (legacyDeploymentStateDetected) {
    throw new Error(
      "This browser contains a previous v2/v3/v4 TOMAN deployment record. This version adds OracleRegistry and the live TomanPriceOracle dependency to the V3 market registry and cannot safely resume that record. Export and inspect the previous deployment manifest/transactions first; do not clear browser storage or deploy again until the previous on-chain state is understood."
    );
  }
  if (!provider || !signer) await connectWallet();
  const network = await provider.getNetwork();
  if (network.chainId !== CHAIN_ID) {
    throw new Error("Wrong network. Switch MetaMask to DotOne Smart Chain (chain ID 505).");
  }
  const current = getAddress(await signer.getAddress());
  const expected = normalizeAddress($("expectedDeployer").value.trim(), "Expected deployer");
  if (current !== expected) {
    throw new Error("Connected MetaMask account " + current + " does not match expected deployer " + expected + ".");
  }
  deployer = current;
  if (state.deployer && state.deployer.toLowerCase() !== deployer.toLowerCase()) {
    throw new Error("This browser has a saved deployment for a different deployer address. Do not mix deployment sessions.");
  }
  state.deployer = deployer;
  state.chainId = Number(CHAIN_ID);
  const enteredRoles = readRoles();
  const enteredMarketContracts = readMarketContracts(enteredRoles);
  if (state.addresses && Object.keys(state.addresses).length > 0 && state.roles) {
    for (const key of Object.keys(enteredRoles)) {
      if (enteredRoles[key].toLowerCase() !== state.roles[key].toLowerCase()) {
        throw new Error("Operational role addresses are locked after the first deployment. Restore the originally saved role addresses to resume.");
      }
    }
    for (const key of Object.keys(enteredMarketContracts)) {
      if (enteredMarketContracts[key].toLowerCase() !== state.marketContracts?.[key]?.toLowerCase()) {
        throw new Error("DotOne V3 contract addresses are locked after deployment starts. Restore the originally saved addresses to resume.");
      }
    }
  } else {
    state.roles = enteredRoles;
    state.marketContracts = enteredMarketContracts;
  }
  persist();
  await reconcilePendingTransactions();
}

async function connectWallet() {
  if (!window.ethereum) throw new Error("MetaMask was not detected. Open this page in a browser with MetaMask enabled.");
  provider = new BrowserProvider(window.ethereum);
  await provider.send("eth_requestAccounts", []);
  signer = await provider.getSigner();
  const address = getAddress(await signer.getAddress());
  const network = await provider.getNetwork();
  const balance = await provider.getBalance(address);
  $("balance").value = formatEther(balance) + " DOTO";
  $("walletStatus").textContent = "Connected: " + address + " | Chain ID: " + network.chainId.toString();
  deployer = address;
  if (network.chainId === CHAIN_ID) log("Wallet connected on DotOne: " + address);
  else log("Wallet connected on chain " + network.chainId.toString() + ". Switch to DotOne before sending any transaction.");
}

async function switchNetwork() {
  if (!window.ethereum) throw new Error("MetaMask was not detected.");
  try {
    await window.ethereum.request({
      method: "wallet_switchEthereumChain",
      params: [{ chainId: CHAIN_HEX }]
    });
  } catch (error) {
    if (error && (error.code === 4902 || String(error.message || "").includes("4902"))) {
      await window.ethereum.request({
        method: "wallet_addEthereumChain",
        params: [{
          chainId: CHAIN_HEX,
          chainName: "DotOne Smart Chain",
          nativeCurrency: { name: "DOTO", symbol: "DOTO", decimals: 18 },
          rpcUrls: [RPC_URL],
          blockExplorerUrls: [EXPLORER_URL]
        }]
      });
    } else {
      throw error;
    }
  }
  await connectWallet();
}

async function loadArtifact(name) {
  if (artifacts[name]) return artifacts[name];
  const response = await fetch("/artifacts/" + name + ".json", { cache: "no-store" });
  if (!response.ok) {
    throw new Error("Missing " + name + " artifact. Run forge build and npm run artifacts:copy inside deployment-ui.");
  }
  const artifact = await response.json();
  if (!Array.isArray(artifact.abi) || typeof artifact.bytecode !== "string" || !artifact.bytecode.startsWith("0x")) {
    throw new Error("Invalid deployment artifact for " + name + ".");
  }
  artifacts[name] = artifact;
  return artifact;
}

async function contractAt(name, address, runner = signer) {
  const artifact = await loadArtifact(name);
  return new Contract(address, artifact.abi, runner);
}

async function preflight() {
  requireAck();
  await ensureWallet();
  const balance = await provider.getBalance(deployer);
  $("balance").value = formatEther(balance) + " DOTO";
  const names = [
    "TomanToken", "TomanEmergencyCouncil", "ReserveRegistry", "ReserveAttestationController", "IssuanceController", "RedemptionController",
    "TomanTimelock", "IdentityRegistry", "HolderAssembly", "CoalitionManager", "DualChamberGovernor",
    "OracleRegistry", "TomanPriceOracle", "TomanMarketRegistry", "TomanGovernedLiquidityVault", "TradeFactory",
    "TomanMarginEngine"
  ];
  for (const name of names) await loadArtifact(name);

  const v3Validation = await validateMarketContracts(state.marketContracts);
  state.marketContracts.wrappedNativeToken = v3Validation.wrappedNativeToken;
  persist();
  log("DotOne V3 verified on connected chain: factory links match; official WETH9()/WDOTO wrapper " +
    v3Validation.wrappedNativeToken + " is live; fee tiers " +
    v3Validation.feeInfo.map((item) => item.fee + "/" + item.tickSpacing).join(", ") + ".");

  const thresholdSigners = [
    state.roles.reserveAttestor,
    state.roles.reserveAttestor2,
    state.roles.reserveAttestor3,
    state.roles.reserveAttestor4,
    state.roles.reserveAttestor5,
    state.roles.redemptionOperator,
    state.roles.redemptionSigner2,
    state.roles.redemptionSigner3,
    state.roles.redemptionSigner4,
    state.roles.redemptionSigner5,
    state.roles.emergencySigner1,
    state.roles.emergencySigner2,
    state.roles.emergencySigner3,
    state.roles.emergencySigner4,
    state.roles.emergencySigner5
  ];
  for (const address of thresholdSigners) {
    const code = await provider.getCode(address);
    if (code && code !== "0x") {
      throw new Error("Threshold signers must be EOA addresses with ECDSA keys. ERC-1271/Safe contract wallets are not supported by the current signer verification.");
    }
  }

  log("Preflight passed: chain ID, deployer account, seventeen unique role/signing wallets, three live DotOne V3 contracts, seventeen artifacts and fifteen EOA threshold signers are present.");
  log("DOTO balance: " + formatEther(balance) + ". Exact cost depends on live gas and bytecode; this tool does not promise that a fixed balance is sufficient.");
  return { roles: state.roles, balance };
}

async function waitTx(tx, label, onConfirmed, metadata = {}) {
  log(label + " — submitted: " + tx.hash);
  state.pendingTransactions = state.pendingTransactions || [];
  state.pendingTransactions.push({
    hash: tx.hash,
    label,
    contractName: metadata.contractName || null
  });
  persist();

  const receipt = await tx.wait(2);
  if (!receipt || receipt.status !== 1) {
    state.pendingTransactions = state.pendingTransactions.filter((item) => item.hash !== tx.hash);
    persist();
    throw new Error(label + " failed or was reverted. Tx: " + tx.hash);
  }

  if (onConfirmed) await onConfirmed(receipt);
  state.transactions = state.transactions || [];
  if (!state.transactions.some((item) => item.hash === tx.hash)) {
    state.transactions.push({
      label,
      hash: tx.hash,
      blockNumber: Number(receipt.blockNumber),
      gasUsed: receipt.gasUsed.toString()
    });
  }
  state.pendingTransactions = state.pendingTransactions.filter((item) => item.hash !== tx.hash);
  persist();
  log(label + " — confirmed in block " + receipt.blockNumber + ".");
  return receipt;
}

async function reconcilePendingTransactions() {
  const pending = Array.isArray(state.pendingTransactions) ? [...state.pendingTransactions] : [];
  for (const item of pending) {
    const receipt = await provider.getTransactionReceipt(item.hash);
    if (!receipt) {
      const transaction = await provider.getTransaction(item.hash);
      if (transaction) {
        throw new Error("Transaction " + item.hash + " is still pending. Wait for it to be mined; do not retry or redeploy yet.");
      }
      throw new Error("RPC cannot find saved transaction " + item.hash + ". Check this hash in DotScan before doing anything else.");
    }

    const latestBlock = await provider.getBlockNumber();
    const confirmations = latestBlock - Number(receipt.blockNumber) + 1;
    if (confirmations < 2) {
      throw new Error("Saved transaction " + item.hash + " has " + confirmations + "/2 confirmations. Wait before resuming.");
    }

    if (receipt.status !== 1) {
      state.pendingTransactions = state.pendingTransactions.filter((entry) => entry.hash !== item.hash);
      persist();
      log("Previously pending transaction reverted: " + item.hash + ". Inspect it, then retry the incomplete step.");
      continue;
    }

    if (item.contractName) {
      if (!receipt.contractAddress) throw new Error("Confirmed deployment receipt has no contract address: " + item.hash);
      const address = getAddress(receipt.contractAddress);
      const code = await provider.getCode(address);
      if (!code || code === "0x") throw new Error("Confirmed deployment has no runtime code at " + address + ".");
      state.addresses = state.addresses || {};
      state.addresses[item.contractName] = address;
    }

    state.transactions = state.transactions || [];
    if (!state.transactions.some((entry) => entry.hash === item.hash)) {
      state.transactions.push({
        label: item.label,
        hash: item.hash,
        blockNumber: Number(receipt.blockNumber),
        gasUsed: receipt.gasUsed.toString()
      });
    }
    state.pendingTransactions = state.pendingTransactions.filter((entry) => entry.hash !== item.hash);
    persist();
    log("Recovered confirmed transaction " + item.hash + (item.contractName ? "; " + item.contractName + " at " + receipt.contractAddress : "") + ".");
  }
}

async function estimateDeploymentCost(factory, name, args) {
  try {
    const request = await factory.getDeployTransaction(...args);
    const gasLimit = await signer.estimateGas(request);
    const feeData = await provider.getFeeData();
    const gasPrice = feeData.maxFeePerGas ?? feeData.gasPrice;
    if (!gasPrice) {
      log("Gas price estimate unavailable for " + name + "; MetaMask will show the network fee before approval.");
      return;
    }
    const estimatedCost = gasLimit * gasPrice;
    const withBuffer = estimatedCost * 125n / 100n;
    const balance = await provider.getBalance(deployer);
    log(name + " gas estimate: " + formatEther(estimatedCost) + " DOTO; 25% buffer: " + formatEther(withBuffer) + " DOTO.");
    if (balance < withBuffer) {
      throw new Error("BALANCE_TOO_LOW: current balance " + formatEther(balance) + " DOTO is below the estimated cost plus 25% buffer for " + name + ".");
    }
  } catch (error) {
    if (String(error?.message || error).startsWith("BALANCE_TOO_LOW:")) throw error;
    log("RPC gas estimate unavailable for " + name + ": " + (error?.shortMessage || error?.message || String(error)) + ". MetaMask will calculate the fee before you approve.");
  }
}

async function deployOne(name, args) {
  state.addresses = state.addresses || {};
  if (state.addresses[name]) {
    const code = await provider.getCode(state.addresses[name]);
    if (code && code !== "0x") {
      log(name + " already recorded at " + state.addresses[name] + "; reusing.");
      return state.addresses[name];
    }
    throw new Error("Saved address for " + name + " has no contract code. Export the manifest and inspect before continuing.");
  }

  const artifact = await loadArtifact(name);
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer);
  await estimateDeploymentCost(factory, name, args);
  log("Deploying " + name + ". Confirm the contract creation transaction in MetaMask.");
  const instance = await factory.deploy(...args);
  const deploymentTx = instance.deploymentTransaction();
  if (!deploymentTx) throw new Error("MetaMask did not return a deployment transaction for " + name + ".");
  await waitTx(deploymentTx, "Deploy " + name, async (receipt) => {
    const deployedAddress = getAddress(receipt.contractAddress || await instance.getAddress());
    const code = await provider.getCode(deployedAddress);
    if (!code || code === "0x") throw new Error(name + " deployment returned no runtime bytecode at " + deployedAddress);
    state.addresses[name] = deployedAddress;
  }, { contractName: name });
  log(name + " deployed at " + state.addresses[name] + " — " + EXPLORER_URL + "/address/" + state.addresses[name]);
  return state.addresses[name];
}

async function deployCore() {
  requireAck();
  await ensureWallet();
  await preflight();
  state.addresses = state.addresses || {};
  persist();

  const token = await deployOne("TomanToken", [deployer, deployer, deployer]);
  const emergencySigners = [
    state.roles.emergencySigner1,
    state.roles.emergencySigner2,
    state.roles.emergencySigner3,
    state.roles.emergencySigner4,
    state.roles.emergencySigner5
  ];
  const emergencyCouncil = await deployOne("TomanEmergencyCouncil", [deployer, token, emergencySigners]);
  const reserves = await deployOne("ReserveRegistry", [deployer, token, deployer]);
  const reserveSigners = [
    state.roles.reserveAttestor,
    state.roles.reserveAttestor2,
    state.roles.reserveAttestor3,
    state.roles.reserveAttestor4,
    state.roles.reserveAttestor5
  ];
  const reserveAttestationController = await deployOne(
    "ReserveAttestationController",
    [deployer, reserves, reserveSigners, 3]
  );
  const reserveRegistry = await contractAt("ReserveRegistry", reserves);
  const reserveAttestorRole = await reserveRegistry.ATTESTOR_ROLE();
  await ensureRole(
    reserveRegistry,
    reserveAttestorRole,
    reserveAttestationController,
    "ReserveRegistry 3-of-5 attestation controller"
  );
  await renounceIfHeld(
    reserveRegistry,
    reserveAttestorRole,
    deployer,
    "temporary single-attestor bootstrap role"
  );
  await deployOne("IssuanceController", [deployer, token, reserves, state.roles.issuerOperator]);
  const settlementSigners = [
    state.roles.redemptionOperator,
    state.roles.redemptionSigner2,
    state.roles.redemptionSigner3,
    state.roles.redemptionSigner4,
    state.roles.redemptionSigner5
  ];
  const redemption = await deployOne("RedemptionController", [deployer, token, reserves, settlementSigners, 3]);
  const timelock = await deployOne("TomanTimelock", [deployer]);
  await deployOne("TradeFactory", [timelock, token]);
  const oracleRegistry = await deployOne("OracleRegistry", [deployer, deployer]);
  const priceOracle = await deployOne("TomanPriceOracle", [deployer, deployer, oracleRegistry]);
  await deployOne("TomanMarginEngine", [timelock, emergencyCouncil, token, priceOracle]);
  const identities = await deployOne("IdentityRegistry", [deployer, state.roles.identityAttestor]);
  const holderAssembly = await deployOne("HolderAssembly", [identities]);
  await deployOne("CoalitionManager", [identities]);
  await deployOne("DualChamberGovernor", [token, identities, holderAssembly, timelock]);

  await deployOne("TomanMarketRegistry", [
    timelock,
    token,
    state.marketContracts.factory,
    state.marketContracts.positionManager,
    state.marketContracts.swapRouter,
    state.addresses.TomanPriceOracle
  ]);
  await deployOne("TomanGovernedLiquidityVault", [
    timelock,
    state.addresses.TomanMarketRegistry,
    state.marketContracts.positionManager
  ]);

  log("All seventeen TOMAN, reserve-attestation, oracle, governance, market, commerce and margin contracts are deployed. TradeFactory creates isolated TOMAN-only escrow clones. Margin markets remain disabled until Timelock configures fresh TOMAN-denominated oracle pairs, insurance is funded and a keeper is operational.");

}

async function sendContractTx(contract, method, args, label) {
  const tx = await contract[method](...args);
  await waitTx(tx, label);
}

async function ensureRole(contract, role, account, label) {
  if (!(await contract.hasRole(role, account))) {
    await sendContractTx(contract, "grantRole", [role, account], "Grant " + label);
  } else {
    log(label + " already granted; skipping.");
  }
}

async function renounceIfHeld(contract, role, account, label) {
  if (await contract.hasRole(role, account)) {
    await sendContractTx(contract, "renounceRole", [role, account], "Renounce deployer " + label);
  } else {
    log("Deployer no longer holds " + label + "; skipping.");
  }
}

async function configureSystem() {
  requireAck();
  await ensureWallet();
  const a = state.addresses || {};
  const required = [
    "TomanToken", "TomanEmergencyCouncil", "ReserveRegistry", "ReserveAttestationController", "IssuanceController", "RedemptionController",
    "TomanTimelock", "IdentityRegistry", "HolderAssembly", "CoalitionManager", "DualChamberGovernor",
    "OracleRegistry", "TomanPriceOracle", "TomanMarketRegistry", "TomanGovernedLiquidityVault", "TradeFactory", "TomanMarginEngine"
  ];
  for (const name of required) {
    if (!a[name]) throw new Error("Missing deployment address for " + name + ". Complete or resume the core deployment first.");
    const code = await provider.getCode(a[name]);
    if (!code || code === "0x") throw new Error("No code found at " + name + " address " + a[name]);
  }

  const token = await contractAt("TomanToken", a.TomanToken);
  const emergencyCouncil = await contractAt("TomanEmergencyCouncil", a.TomanEmergencyCouncil);
  const reserves = await contractAt("ReserveRegistry", a.ReserveRegistry);
  const reserveAttestationController = await contractAt("ReserveAttestationController", a.ReserveAttestationController);
  const issuance = await contractAt("IssuanceController", a.IssuanceController);
  const redemption = await contractAt("RedemptionController", a.RedemptionController);
  const timelock = await contractAt("TomanTimelock", a.TomanTimelock);
  const identities = await contractAt("IdentityRegistry", a.IdentityRegistry);
  const oracleRegistry = await contractAt("OracleRegistry", a.OracleRegistry);
  const priceOracle = await contractAt("TomanPriceOracle", a.TomanPriceOracle);
  const marketRegistry = await contractAt("TomanMarketRegistry", a.TomanMarketRegistry);
  const liquidityVault = await contractAt("TomanGovernedLiquidityVault", a.TomanGovernedLiquidityVault);
  const tradeFactory = await contractAt("TradeFactory", a.TradeFactory);
  const marginEngine = await contractAt("TomanMarginEngine", a.TomanMarginEngine);

  const boundMarginEngine = await emergencyCouncil.marginEngine();
  if (boundMarginEngine === ZERO) {
    await sendContractTx(emergencyCouncil, "setMarginEngine", [a.TomanMarginEngine], "Bind Emergency Council to TomanMarginEngine");
  } else if (boundMarginEngine.toLowerCase() !== a.TomanMarginEngine.toLowerCase()) {
    throw new Error("Emergency Council is already bound to a different margin engine.");
  }

  const issuanceNow = await token.issuanceController();
  if (issuanceNow === ZERO) await sendContractTx(token, "setIssuanceController", [a.IssuanceController], "Set token issuance controller");
  else if (issuanceNow.toLowerCase() !== a.IssuanceController.toLowerCase()) throw new Error("Token is already bound to a different IssuanceController.");

  const redemptionRole = await reserves.REDEMPTION_CONTROLLER_ROLE();
  await ensureRole(reserves, redemptionRole, a.RedemptionController, "RedemptionController role on ReserveRegistry");
  const attestorRole = await reserves.ATTESTOR_ROLE();
  await ensureRole(reserves, attestorRole, a.ReserveAttestationController, "ReserveAttestationController 3-of-5 role on ReserveRegistry");
  await renounceIfHeld(reserves, attestorRole, deployer, "temporary ReserveRegistry single-attestor role");
  await ensureRole(token, await token.FROZEN_REFUND_ROLE(), a.RedemptionController, "RedemptionController frozen-recipient refund role");

  const holderNow = await identities.holderAssembly();
  if (holderNow === ZERO) await sendContractTx(identities, "setHolderAssembly", [a.HolderAssembly], "Set HolderAssembly");
  else if (holderNow.toLowerCase() !== a.HolderAssembly.toLowerCase()) throw new Error("IdentityRegistry is already bound to a different HolderAssembly.");

  const defaultAdmin = await token.DEFAULT_ADMIN_ROLE();
  await ensureRole(token, await token.PAUSER_ROLE(), a.TomanEmergencyCouncil, "EmergencyCouncil PAUSER role");
  await ensureRole(token, await token.UNPAUSER_ROLE(), a.TomanEmergencyCouncil, "EmergencyCouncil UNPAUSER role");
  await ensureRole(token, await token.ACCOUNT_FREEZER_ROLE(), a.TomanEmergencyCouncil, "EmergencyCouncil account-freezer role");
  await ensureRole(token, await token.PAUSER_ROLE(), a.TomanTimelock, "Timelock emergency pause recovery");
  await ensureRole(token, await token.UNPAUSER_ROLE(), a.TomanTimelock, "Timelock emergency unpause recovery");
  await renounceIfHeld(token, await token.PAUSER_ROLE(), deployer, "temporary PAUSER_ROLE");
  await renounceIfHeld(token, await token.UNPAUSER_ROLE(), deployer, "temporary UNPAUSER_ROLE");
  await ensureRole(identities, defaultAdmin, a.TomanTimelock, "IdentityRegistry admin to Timelock");
  await ensureRole(emergencyCouncil, defaultAdmin, a.TomanTimelock, "EmergencyCouncil admin to Timelock");
  await ensureRole(oracleRegistry, defaultAdmin, a.TomanTimelock, "OracleRegistry admin to Timelock");
  await ensureRole(oracleRegistry, await oracleRegistry.ORACLE_ADMIN_ROLE(), a.TomanTimelock, "OracleRegistry oracle admin to Timelock");
  await ensureRole(priceOracle, defaultAdmin, a.TomanTimelock, "TomanPriceOracle admin to Timelock");
  await ensureRole(priceOracle, await priceOracle.PRICE_ADMIN_ROLE(), a.TomanTimelock, "TomanPriceOracle price admin to Timelock");
  await renounceIfHeld(oracleRegistry, await oracleRegistry.ORACLE_ADMIN_ROLE(), deployer, "temporary ORACLE_ADMIN_ROLE");
  await renounceIfHeld(priceOracle, await priceOracle.PRICE_ADMIN_ROLE(), deployer, "temporary PRICE_ADMIN_ROLE");
  await ensureRole(timelock, await timelock.PROPOSER_ROLE(), a.DualChamberGovernor, "Governor proposer");
  await ensureRole(timelock, await timelock.CANCELLER_ROLE(), a.DualChamberGovernor, "Governor canceller");

  const adminTargets = [
    ["TomanToken", token],
    ["TomanEmergencyCouncil", emergencyCouncil],
    ["ReserveRegistry", reserves],
    ["ReserveAttestationController", reserveAttestationController],
    ["IssuanceController", issuance],
    ["RedemptionController", redemption],
    ["OracleRegistry", oracleRegistry],
    ["TomanPriceOracle", priceOracle],
    ["TomanMarketRegistry", marketRegistry],
    ["TradeFactory", tradeFactory],
    ["TomanMarginEngine", marginEngine]
  ];
  for (const [name, contract] of adminTargets) {
    await ensureRole(contract, defaultAdmin, a.TomanTimelock, name + " admin to Timelock");
  }
  for (const [name, contract] of adminTargets) {
    await renounceIfHeld(contract, defaultAdmin, deployer, name + " DEFAULT_ADMIN_ROLE");
  }
  await renounceIfHeld(identities, defaultAdmin, deployer, "IdentityRegistry DEFAULT_ADMIN_ROLE");
  await renounceIfHeld(timelock, defaultAdmin, deployer, "Timelock bootstrap admin");

  log("Market registry, margin engine and LP NFT vault are Timelock-administered; Emergency Council can pause the margin engine with 3-of-5 signatures. Quote tokens and leveraged markets remain disabled pending governance configuration of official oracle sources, pair IDs and funded insurance.");
}

async function verifySystem() {
  await ensureWallet();
  const a = state.addresses || {};
  const r = state.roles || readRoles();
  const required = [
    "TomanToken", "TomanEmergencyCouncil", "ReserveRegistry", "ReserveAttestationController", "IssuanceController", "RedemptionController",
    "TomanTimelock", "OracleRegistry", "TomanPriceOracle", "IdentityRegistry", "HolderAssembly",
    "CoalitionManager", "DualChamberGovernor", "TomanMarketRegistry", "TomanGovernedLiquidityVault", "TradeFactory",
    "TomanMarginEngine"
  ];
  for (const name of required) {
    if (!a[name]) throw new Error("Missing " + name + " address.");
    const code = await provider.getCode(a[name]);
    if (!code || code === "0x") throw new Error("No runtime code at " + name + ".");
  }

  const token = await contractAt("TomanToken", a.TomanToken, provider);
  const emergencyCouncil = await contractAt("TomanEmergencyCouncil", a.TomanEmergencyCouncil, provider);
  const reserves = await contractAt("ReserveRegistry", a.ReserveRegistry, provider);
  const reserveAttestationController = await contractAt("ReserveAttestationController", a.ReserveAttestationController, provider);
  const issuance = await contractAt("IssuanceController", a.IssuanceController, provider);
  const redemption = await contractAt("RedemptionController", a.RedemptionController, provider);
  const timelock = await contractAt("TomanTimelock", a.TomanTimelock, provider);
  const identities = await contractAt("IdentityRegistry", a.IdentityRegistry, provider);
  const governor = await contractAt("DualChamberGovernor", a.DualChamberGovernor, provider);
  const oracleRegistry = await contractAt("OracleRegistry", a.OracleRegistry, provider);
  const priceOracle = await contractAt("TomanPriceOracle", a.TomanPriceOracle, provider);
  const marketRegistry = await contractAt("TomanMarketRegistry", a.TomanMarketRegistry, provider);
  const liquidityVault = await contractAt("TomanGovernedLiquidityVault", a.TomanGovernedLiquidityVault, provider);
  const tradeFactory = await contractAt("TradeFactory", a.TradeFactory, provider);
  const marginEngine = await contractAt("TomanMarginEngine", a.TomanMarginEngine, provider);

  const eq = (actual, expected, label) => {
    if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
      throw new Error(label + " mismatch. Expected " + expected + ", got " + actual);
    }
  };
  eq(await token.issuanceController(), a.IssuanceController, "Token issuanceController");
  eq(await reserves.token(), a.TomanToken, "ReserveRegistry token");
  eq(await issuance.token(), a.TomanToken, "IssuanceController token");
  eq(await issuance.reserves(), a.ReserveRegistry, "IssuanceController reserves");
  eq(await redemption.token(), a.TomanToken, "RedemptionController token");
  eq(await redemption.reserves(), a.ReserveRegistry, "RedemptionController reserves");
  eq(await identities.holderAssembly(), a.HolderAssembly, "IdentityRegistry HolderAssembly");
  eq(await governor.token(), a.TomanToken, "Governor token");
  eq(await governor.identityRegistry(), a.IdentityRegistry, "Governor IdentityRegistry");
  eq(await governor.holderAssembly(), a.HolderAssembly, "Governor HolderAssembly");
  eq(await governor.timelock(), a.TomanTimelock, "Governor Timelock");
  eq(await marketRegistry.tomanToken(), a.TomanToken, "MarketRegistry TOMAN token");
  eq(await marketRegistry.v3Factory(), state.marketContracts.factory, "MarketRegistry V3 factory");
  eq(await marketRegistry.positionManager(), state.marketContracts.positionManager, "MarketRegistry position manager");
  eq(await marketRegistry.swapRouter(), state.marketContracts.swapRouter, "MarketRegistry swap router");
  eq(await marketRegistry.priceOracle(), a.TomanPriceOracle, "MarketRegistry price oracle");
  eq(await priceOracle.oracleRegistry(), a.OracleRegistry, "TomanPriceOracle OracleRegistry");
  eq(await marketRegistry.wrappedNativeToken(), state.marketContracts.wrappedNativeToken, "MarketRegistry official V3 wrapped-native token");
  eq(await liquidityVault.governanceTimelock(), a.TomanTimelock, "LiquidityVault Timelock");
  eq(await liquidityVault.marketRegistry(), a.TomanMarketRegistry, "LiquidityVault market registry");
  eq(await liquidityVault.positionManager(), state.marketContracts.positionManager, "LiquidityVault position manager");
  eq(await tradeFactory.tomanToken(), a.TomanToken, "TradeFactory TOMAN token");
  eq(await marginEngine.toman(), a.TomanToken, "TomanMarginEngine TOMAN collateral");
  eq(await marginEngine.priceOracle(), a.TomanPriceOracle, "TomanMarginEngine price oracle");
  eq(await emergencyCouncil.marginEngine(), a.TomanMarginEngine, "EmergencyCouncil margin engine");
  const escrowImplementation = await tradeFactory.escrowImplementation();
  if (!escrowImplementation || escrowImplementation === ZERO || !(await provider.getCode(escrowImplementation))) {
    throw new Error("TradeFactory escrow implementation is missing runtime code.");
  }
  if (await tradeFactory.paused()) throw new Error("TradeFactory creation is unexpectedly paused immediately after deployment.");
  if (!(await tradeFactory.hasRole(await tradeFactory.PAUSER_ROLE(), a.TomanTimelock))) throw new Error("TradeFactory PAUSER role is not held by Timelock.");
  if (!(await tradeFactory.hasRole(await tradeFactory.UNPAUSER_ROLE(), a.TomanTimelock))) throw new Error("TradeFactory UNPAUSER role is not held by Timelock.");
  for (const fee of [500, 3000, 10000]) {
    const spacing = await marketRegistry.tickSpacing(fee);
    if (spacing <= 0n) throw new Error("Market registry did not cache the Factory tick spacing for fee tier " + fee);
    if (await marketRegistry.feeTierEnabled(fee)) {
      throw new Error("A TOMAN fee tier is unexpectedly enabled immediately after deployment: " + fee);
    }
  }
  for (const pairId of [
    await priceOracle.IRR_PER_USDT(),
    await priceOracle.IRR_PER_DAI(),
    await priceOracle.USDT_PER_DOTO()
  ]) {
    const pairConfig = await priceOracle.pairConfig(pairId);
    if (pairConfig.enabled) throw new Error("A market price pair is unexpectedly enabled immediately after deployment.");
  }
  for (const quoteKind of [0, 1, 2]) {
    const [quoteToken, , , enabled] = await marketRegistry.quoteAsset(quoteKind);
    const [, priceConfigured] = await marketRegistry.marketPriceConfig(quoteKind);
    eq(quoteToken, ZERO, "Quote asset must remain unconfigured at initial deployment (kind " + quoteKind + ")");
    if (enabled || priceConfigured) {
      throw new Error("A TOMAN quote asset or market price was unexpectedly enabled at initial deployment (kind " + quoteKind + ").");
    }
  }

  const admin = await token.DEFAULT_ADMIN_ROLE();
  const managed = [
    ["TomanToken", token],
    ["TomanEmergencyCouncil", emergencyCouncil],
    ["ReserveRegistry", reserves],
    ["ReserveAttestationController", reserveAttestationController],
    ["IssuanceController", issuance],
    ["RedemptionController", redemption],
    ["IdentityRegistry", identities],
    ["OracleRegistry", oracleRegistry],
    ["TomanPriceOracle", priceOracle],
    ["TomanMarketRegistry", marketRegistry],
    ["TradeFactory", tradeFactory],
    ["TomanMarginEngine", marginEngine]
  ];
  for (const [name, contract] of managed) {
    if (!(await contract.hasRole(admin, a.TomanTimelock))) throw new Error(name + " is not administered by Timelock.");
    if (await contract.hasRole(admin, deployer)) throw new Error("Deployer still has DEFAULT_ADMIN_ROLE on " + name + ".");
  }

  if (!(await oracleRegistry.hasRole(admin, a.TomanTimelock))) throw new Error("OracleRegistry is not administered by Timelock.");
  if (!(await oracleRegistry.hasRole(await oracleRegistry.ORACLE_ADMIN_ROLE(), a.TomanTimelock))) throw new Error("OracleRegistry ORACLE_ADMIN_ROLE is not held by Timelock.");
  if (await oracleRegistry.hasRole(admin, deployer) || await oracleRegistry.hasRole(await oracleRegistry.ORACLE_ADMIN_ROLE(), deployer)) {
    throw new Error("Deployer still retains an OracleRegistry administration role.");
  }
  if (!(await priceOracle.hasRole(admin, a.TomanTimelock))) throw new Error("TomanPriceOracle is not administered by Timelock.");
  if (!(await priceOracle.hasRole(await priceOracle.PRICE_ADMIN_ROLE(), a.TomanTimelock))) throw new Error("TomanPriceOracle PRICE_ADMIN_ROLE is not held by Timelock.");
  if (!(await marginEngine.hasRole(await marginEngine.PAUSER_ROLE(), a.TomanEmergencyCouncil))) throw new Error("EmergencyCouncil margin PAUSER role is missing.");
  if (!(await marginEngine.hasRole(await marginEngine.UNPAUSER_ROLE(), a.TomanTimelock))) throw new Error("Timelock margin UNPAUSER role is missing.");
  if (!(await marginEngine.hasRole(await marginEngine.EMERGENCY_SETTLEMENT_ROLE(), a.TomanEmergencyCouncil))) throw new Error("EmergencyCouncil margin EMERGENCY_SETTLEMENT_ROLE is missing.");
  if (await priceOracle.hasRole(admin, deployer) || await priceOracle.hasRole(await priceOracle.PRICE_ADMIN_ROLE(), deployer)) {
    throw new Error("Deployer still retains a TomanPriceOracle administration role.");
  }

  if (!(await timelock.hasRole(admin, a.TomanTimelock))) throw new Error("Timelock self-admin role is missing.");
  if (await timelock.hasRole(admin, deployer)) throw new Error("Deployer still has Timelock admin.");
  if (!(await timelock.hasRole(await timelock.PROPOSER_ROLE(), a.DualChamberGovernor))) throw new Error("Governor proposer role is missing.");
  if (!(await timelock.hasRole(await timelock.CANCELLER_ROLE(), a.DualChamberGovernor))) throw new Error("Governor canceller role is missing.");
  if (!(await timelock.hasRole(await timelock.EXECUTOR_ROLE(), ZERO))) throw new Error("Open executor role is missing.");
  if ((await timelock.getMinDelay()) < 259200n) throw new Error("Timelock delay is below 72 hours.");

  eq(await emergencyCouncil.token(), a.TomanToken, "EmergencyCouncil token");
  eq(await emergencyCouncil.SIGNATURE_THRESHOLD(), 3n, "EmergencyCouncil signature threshold");
  eq(await emergencyCouncil.SIGNER_COUNT(), 5n, "EmergencyCouncil signer count");
  for (const emergencySigner of [
    r.emergencySigner1,
    r.emergencySigner2,
    r.emergencySigner3,
    r.emergencySigner4,
    r.emergencySigner5
  ]) {
    if (!(await emergencyCouncil.emergencySigners(emergencySigner))) {
      throw new Error("Emergency signer is not configured: " + emergencySigner);
    }
  }
  const pauserRole = await token.PAUSER_ROLE();
  const unpauserRole = await token.UNPAUSER_ROLE();
  const freezerRole = await token.ACCOUNT_FREEZER_ROLE();
  if (!(await token.hasRole(pauserRole, a.TomanEmergencyCouncil))) throw new Error("EmergencyCouncil PAUSER role is missing.");
  if (!(await token.hasRole(unpauserRole, a.TomanEmergencyCouncil))) throw new Error("EmergencyCouncil UNPAUSER role is missing.");
  if (!(await token.hasRole(freezerRole, a.TomanEmergencyCouncil))) throw new Error("EmergencyCouncil account-freezer role is missing.");
  if (!(await token.hasRole(await token.FROZEN_REFUND_ROLE(), a.RedemptionController))) throw new Error("RedemptionController frozen-refund role is missing.");
  if (!(await token.hasRole(pauserRole, a.TomanTimelock))) throw new Error("Timelock PAUSER recovery role is missing.");
  if (!(await token.hasRole(unpauserRole, a.TomanTimelock))) throw new Error("Timelock UNPAUSER recovery role is missing.");
  if (await token.hasRole(pauserRole, deployer) || await token.hasRole(unpauserRole, deployer)) {
    throw new Error("Deployer still holds a direct pause/unpause role.");
  }
  const attestorRole = await reserves.ATTESTOR_ROLE();
  eq(await reserveAttestationController.reserves(), a.ReserveRegistry, "ReserveAttestationController ReserveRegistry");
  eq(await reserveAttestationController.signatureThreshold(), 3n, "Reserve attestation signature threshold");
  eq(await reserveAttestationController.signerCount(), 5n, "Reserve attestation signer count");
  if (!(await reserves.hasRole(attestorRole, a.ReserveAttestationController))) throw new Error("ReserveAttestationController ATTESTOR_ROLE is missing.");
  if (await reserves.hasRole(attestorRole, deployer)) throw new Error("Deployer still has the direct reserve attestor role.");
  if (await reserves.hasRole(attestorRole, r.reserveAttestor) ||
      await reserves.hasRole(attestorRole, r.reserveAttestor2) ||
      await reserves.hasRole(attestorRole, r.reserveAttestor3) ||
      await reserves.hasRole(attestorRole, r.reserveAttestor4) ||
      await reserves.hasRole(attestorRole, r.reserveAttestor5)) {
    throw new Error("A reserve signer still has direct ATTESTOR_ROLE; all reserve reports must pass through the quorum controller.");
  }
  for (const reserveSigner of [r.reserveAttestor, r.reserveAttestor2, r.reserveAttestor3, r.reserveAttestor4, r.reserveAttestor5]) {
    if (!(await reserveAttestationController.reserveSigners(reserveSigner))) {
      throw new Error("Reserve attestation signer is not configured: " + reserveSigner);
    }
  }
  if (!(await reserveAttestationController.hasRole(admin, a.TomanTimelock))) {
    throw new Error("ReserveAttestationController admin is not held by Timelock.");
  }
  if (await reserveAttestationController.hasRole(admin, deployer)) {
    throw new Error("Deployer still has ReserveAttestationController admin.");
  }
  if (!(await issuance.hasRole(await issuance.ISSUER_ROLE(), r.issuerOperator))) throw new Error("ISSUER_OPERATOR role address mismatch.");
  const settlementSigners = [
    r.redemptionOperator,
    r.redemptionSigner2,
    r.redemptionSigner3,
    r.redemptionSigner4,
    r.redemptionSigner5
  ];
  eq(await redemption.settlementThreshold(), 3n, "RedemptionController settlement threshold");
  eq(await redemption.settlementSignerCount(), 5n, "RedemptionController settlement signer count");
  for (const settlementSigner of settlementSigners) {
    if (!(await redemption.settlementSigners(settlementSigner))) {
      throw new Error("Settlement signer is not configured: " + settlementSigner);
    }
  }
  if (!(await identities.hasRole(await identities.IDENTITY_ATTESTOR_ROLE(), r.identityAttestor))) throw new Error("IDENTITY_ATTESTOR role address mismatch.");

  state.verifiedAt = new Date().toISOString();
  state.verifiedBlock = await provider.getBlockNumber();
  persist();
  log("SUCCESS: seventeen TOMAN/reserve/oracle/market/commerce/margin contracts, verified DotOne V3 links, Timelock-owned LP vault and margin admin, Emergency Council 3-of-5 margin pause, independent 3-of-5 reserve, settlement and emergency quorums, governance roles and 72-hour minimum verified. Markets remain disabled until governance configures fresh feeds and funds insurance.");
}

function renderAddresses() {
  const el = $("addresses");
  if (!state.addresses || Object.keys(state.addresses).length === 0) {
    el.textContent = "No deployment addresses recorded yet.";
    return;
  }
  el.textContent = "";
  for (const [name, address] of Object.entries(state.addresses)) {
    const line = document.createElement("div");
    line.style.margin = "7px 0";
    const label = document.createElement("strong");
    label.textContent = name + ": ";
    const link = document.createElement("a");
    link.href = EXPLORER_URL + "/address/" + address;
    link.target = "_blank";
    link.rel = "noopener noreferrer";
    link.textContent = address;
    line.append(label, link);
    el.append(line);
  }
  $("exportBtn").disabled = false;
}

function exportManifest() {
  const manifest = {
    project: "TOMAN",
    network: "DotOne Smart Chain Mainnet",
    chainId: 505,
    rpcUrl: RPC_URL,
    explorer: EXPLORER_URL,
    deployer: state.deployer || deployer,
    roleAddresses: state.roles,
    marketContracts: state.marketContracts,
    contracts: state.addresses,
    transactions: state.transactions || [],
    verifiedAt: state.verifiedAt || null,
    verifiedBlock: state.verifiedBlock || null,
    exportedAt: new Date().toISOString(),
    warning: "This manifest does not certify reserves, legal approval, audit status or redeemability."
  };
  const blob = new Blob([JSON.stringify(manifest, null, 2)], { type: "application/json" });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = "toman-dotone-deployment-manifest.json";
  anchor.click();
  URL.revokeObjectURL(url);
  log("Deployment manifest exported.");
}

async function run(action) {
  if (busy) return;
  setBusy(true);
  try {
    await action();
  } catch (error) {
    log("ERROR: " + (error?.shortMessage || error?.message || String(error)));
  } finally {
    setBusy(false);
    if (state.addresses && Object.keys(state.addresses).length > 0) {
      $("configureBtn").disabled = false;
      $("verifyBtn").disabled = false;
    }
    if (!provider) $("deployBtn").disabled = true;
  }
}

$("connectBtn").addEventListener("click", () => run(connectWallet));
$("networkBtn").addEventListener("click", () => run(switchNetwork));
$("preflightBtn").addEventListener("click", () => run(preflight));
$("deployBtn").addEventListener("click", () => run(deployCore));
$("configureBtn").addEventListener("click", () => run(configureSystem));
$("verifyBtn").addEventListener("click", () => run(verifySystem));
$("exportBtn").addEventListener("click", exportManifest);

for (const [key, id] of Object.entries(roleFields)) {
  if (state.roles && state.roles[key]) $(id).value = state.roles[key];
}
for (const [key, id] of Object.entries(MARKET_ADDRESS_FIELDS)) {
  if (state.marketContracts && state.marketContracts[key]) $(id).value = state.marketContracts[key];
}
if (state.deployer) $("expectedDeployer").value = state.deployer;
renderAddresses();

if (window.ethereum?.on) {
  window.ethereum.on("accountsChanged", () => window.location.reload());
  window.ethereum.on("chainChanged", () => window.location.reload());
}
