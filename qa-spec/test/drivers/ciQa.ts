import type { Driver } from "../../gen/ciQa.conformance.ts";
import type { CiState } from "../../gen/ciQa.ts";

const SHARD_COUNT = 4;

function freshState(): CiState {
  return {
    trigger: "PullRequest",
    isDraft: true,
    trust: "ForkRepo",
    credMode: "NoCred",
    securityTestPassed: false,
    prTreeReused: false,
    expectedShards: SHARD_COUNT,
    reportedShards: 0,
    failedShards: 0,
    duplicateOrExtra: false,
    journeysCovered: false,
    specSynced: false,
    gateVerdict: false,
    autofix: "NoFix",
    autofixTouchedForbidden: false,
    autofixLoosenedCheck: false,
  };
}

let store = new Map<string, CiState>();
const get = (key: string): CiState => {
  let state = store.get(key);
  if (!state) {
    state = freshState();
    store.set(key, state);
  }
  return state;
};

export const driver: Driver = {
  reset() {
    store = new Map();
  },
  observe(key) {
    return { ...get(key) };
  },
  dispatch(key, event) {
    const s = get(key);
    switch (event.type) {
      case "startRun":
        store.set(key, {
          trigger: event.trigger,
          isDraft: event.trigger === "PullRequest" ? event.isDraft : false,
          trust: event.trigger === "PullRequest" ? event.trust : "SameRepo",
          credMode: "NoCred",
          securityTestPassed: false,
          prTreeReused: false,
          expectedShards: SHARD_COUNT,
          reportedShards: 0,
          failedShards: 0,
          duplicateOrExtra: false,
          journeysCovered: false,
          specSynced: false,
          gateVerdict: false,
          autofix: "NoFix",
          autofixTouchedForbidden: false,
          autofixLoosenedCheck: false,
        });
        return "accepted";
      case "passSecurityCheck":
        if (s.securityTestPassed) return "refused";
        store.set(key, { ...s, securityTestPassed: true });
        return "accepted";
      case "grantAgentCred":
        if (!s.securityTestPassed || s.isDraft || s.trust !== "SameRepo" || s.credMode !== "NoCred") {
          return "refused";
        }
        store.set(key, { ...s, credMode: "AgentCred" });
        return "accepted";
      case "reusePrPass":
        if (s.trigger !== "Push" || s.trust !== "SameRepo" || !event.treeMatchesPr || !event.prChecksPassed || s.prTreeReused) {
          return "refused";
        }
        store.set(key, { ...s, prTreeReused: true });
        return "accepted";
      case "recordShard":
        if (s.reportedShards >= s.expectedShards || s.gateVerdict) return "refused";
        store.set(key, {
          ...s,
          reportedShards: s.reportedShards + 1,
          failedShards: event.passed ? s.failedShards : s.failedShards + 1,
          duplicateOrExtra: s.duplicateOrExtra || event.rogue,
        });
        return "accepted";
      case "checkJourneys":
        if (s.gateVerdict) return "refused";
        store.set(key, { ...s, journeysCovered: event.allCovered });
        return "accepted";
      case "checkSpecSync":
        if (s.gateVerdict) return "refused";
        store.set(key, { ...s, specSynced: event.synced });
        return "accepted";
      case "finalizeGate":
        if (
          s.gateVerdict
          || !s.securityTestPassed
          || !s.journeysCovered
          || !s.specSynced
          || !(s.prTreeReused || (s.reportedShards === s.expectedShards && s.failedShards === 0 && !s.duplicateOrExtra))
        ) {
          return "refused";
        }
        store.set(key, { ...s, gateVerdict: true });
        return "accepted";
      case "runAutofixGuard":
        if (s.trigger !== "Push" || s.trust !== "SameRepo" || s.autofix !== "NoFix") return "refused";
        store.set(key, {
          ...s,
          autofixTouchedForbidden: event.touchedForbidden,
          autofixLoosenedCheck: event.loosenedCheck,
          autofix: event.touchedForbidden || event.loosenedCheck ? "GuardBlocked" : "PrOpened",
        });
        return "accepted";
    }
  },
};
