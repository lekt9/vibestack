import type { Driver } from "../../gen/qaEngine.conformance.ts";
import type { QaState } from "../../gen/qaEngine.ts";
import { classifyFailure } from "../../../packages/vibestack/src/qa/monitor.ts";

const CIRCUIT_THRESHOLD = 3;

function freshState(): QaState {
  return {
    qualification: "Unqualified",
    prereqs: "PrereqsGreen",
    policy: "AutoAgent",
    receipt: "Unverified",
    proofQuoted: false,
    failureClass: "NoFailure",
    repeatedSameSig: 0,
    circuitOpen: false,
    repairPhase: "Idle",
    verifierPinned: false,
    verifierModified: false,
    recheckPassed: false,
  };
}

let store = new Map<string, QaState>();
const get = (key: string): QaState => {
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
      case "qualifySeenRed":
        if (s.qualification !== "Unqualified") return "refused";
        store.set(key, { ...s, qualification: "SeenRed" });
        return "accepted";
      case "waiveQualification":
        if (s.qualification !== "Unqualified") return "refused";
        store.set(key, { ...s, qualification: "Waived" });
        return "accepted";
      case "setPolicy":
        if (s.repairPhase !== "Idle") return "refused";
        store.set(key, { ...s, policy: event.p });
        return "accepted";
      case "prereqFail":
        if (s.prereqs !== "PrereqsGreen" || s.repairPhase !== "Idle") return "refused";
        store.set(key, { ...s, prereqs: "PrereqFailed", receipt: "Blocked", proofQuoted: false });
        return "accepted";
      case "prereqRecover":
        if (s.prereqs !== "PrereqFailed") return "refused";
        store.set(key, { ...s, prereqs: "PrereqsGreen", receipt: "Unverified", proofQuoted: false });
        return "accepted";
      case "recordPass":
        if (s.prereqs !== "PrereqsGreen" || s.qualification === "Unqualified" || !event.hasQuotedProof || s.repairPhase !== "Idle") {
          return "refused";
        }
        store.set(key, { ...s, receipt: "Passing", proofQuoted: true, failureClass: "NoFailure", repeatedSameSig: 0, circuitOpen: false });
        return "accepted";
      case "recordFailure": {
        if (s.prereqs !== "PrereqsGreen" || event.cls === "NoFailure" || s.repairPhase !== "Idle") return "refused";
        const probe = event.cls === "Environmental" ? "ECONNREFUSED 127.0.0.1:8080" : "AssertionError: mismatch";
        const classified = classifyFailure(probe) === "environmental" ? "Environmental" : "Deterministic";
        const nextCount = s.repeatedSameSig + 1;
        store.set(key, {
          ...s,
          receipt: "Failing",
          proofQuoted: false,
          failureClass: classified,
          repeatedSameSig: nextCount,
          circuitOpen: nextCount >= CIRCUIT_THRESHOLD,
        });
        return "accepted";
      }
      case "invalidate":
        if (s.repairPhase !== "Idle" || s.prereqs !== "PrereqsGreen" || s.receipt !== "Passing") return "refused";
        store.set(key, { ...s, receipt: "Unverified", proofQuoted: false });
        return "accepted";
      case "startRepair":
        if (s.prereqs !== "PrereqsGreen" || s.receipt !== "Failing" || s.repairPhase !== "Idle" || s.failureClass !== "Deterministic" || s.circuitOpen) {
          return "refused";
        }
        store.set(
          key,
          s.policy === "ReviewOnly"
            ? { ...s, repairPhase: "ReviewRequired", verifierPinned: false, verifierModified: false, recheckPassed: false }
            : { ...s, repairPhase: "Snapshotted", verifierPinned: true, verifierModified: false, recheckPassed: false },
        );
        return "accepted";
      case "proposeCandidate":
        if (s.repairPhase !== "Snapshotted" || !s.verifierPinned) return "refused";
        store.set(key, { ...s, repairPhase: "Verifying", verifierModified: event.touchedVerifier, recheckPassed: false });
        return "accepted";
      case "verifyCandidate":
        if (s.repairPhase !== "Verifying" || !s.verifierPinned) return "refused";
        store.set(
          key,
          !s.verifierModified && event.testsPassed
            ? { ...s, repairPhase: "Verified", recheckPassed: true }
            : { ...s, repairPhase: "Rejected", recheckPassed: false },
        );
        return "accepted";
      case "closeRepair":
        if (s.repairPhase !== "Verified" && s.repairPhase !== "Rejected" && s.repairPhase !== "ReviewRequired") {
          return "refused";
        }
        store.set(key, { ...s, repairPhase: "Idle", verifierPinned: false, verifierModified: false, recheckPassed: false });
        return "accepted";
    }
  },
};
