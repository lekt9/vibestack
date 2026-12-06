# QA Verification & Repair Engine

Controls how story QA receipts are qualified, invalidated across prerequisites,
classified on failure, and repaired in isolated verifier-pinned worktrees.

## Domain

### Verification and repair state

Every story tracks whether its check has been seen to fail before passing,
whether its upstream prerequisites are green, its repair policy, its receipt
status, whether a pass carries verbatim quoted log evidence, failure
classification and systemic circuit-breaker count, and isolated repair progress.

```quint
type Qualification = Unqualified | SeenRed | Waived
type PrereqState = PrereqsGreen | PrereqFailed
type FailureClass = NoFailure | Deterministic | Environmental
type RepairPolicy = AutoAgent | RecallFirst | CommandFirst | ReviewOnly
type RepairPhase = Idle | Snapshotted | Verifying | Verified | ReviewRequired | Rejected
type ReceiptStatus = Unverified | Passing | Failing | Blocked

type QaState = {
  qualification: Qualification,
  prereqs: PrereqState,
  policy: RepairPolicy,
  receipt: ReceiptStatus,
  proofQuoted: bool,
  failureClass: FailureClass,
  repeatedSameSig: int,
  circuitOpen: bool,
  repairPhase: RepairPhase,
  verifierPinned: bool,
  verifierModified: bool,
  recheckPassed: bool
}
```

### Circuit breaker threshold and initial state

Three identical failure signatures trip the systemic circuit breaker so repair
does not burn tokens on a shared infrastructure failure.

```quint
pure val circuitThreshold = 3

pure val initial: QaState = {
  qualification: Unqualified,
  prereqs: PrereqsGreen,
  policy: AutoAgent,
  receipt: Unverified,
  proofQuoted: false,
  failureClass: NoFailure,
  repeatedSameSig: 0,
  circuitOpen: false,
  repairPhase: Idle,
  verifierPinned: false,
  verifierModified: false,
  recheckPassed: false
}
```

### Repeated signature counts are never negative

```quint
pure def alwaysNonNegativeCount(s: QaState): bool =
  s.repeatedSameSig >= 0
```

## Story: Seen-red qualification and verbatim proof

> As a QA engineer, I want every passing story receipt to come from a check that
> was seen to fail first and quotes verbatim log evidence, so no vacuous test or
> honor-system pass can close a story.

### A check qualifies once seen red or explicitly waived

```quint
pure def canQualifySeenRed(s: QaState): bool =
  s.qualification == Unqualified

pure def qualifySeenRed(s: QaState): QaState =
  { ...s, qualification: SeenRed }

pure def canWaiveQualification(s: QaState): bool =
  s.qualification == Unqualified

pure def waiveQualification(s: QaState): QaState =
  { ...s, qualification: Waived }
```

### Recording a pass requires qualification, green prerequisites, and verbatim proof

```quint
pure def canRecordPass(s: QaState, hasQuotedProof: bool): bool =
  s.prereqs == PrereqsGreen and s.qualification != Unqualified and hasQuotedProof and s.repairPhase == Idle

pure def recordPass(s: QaState, hasQuotedProof: bool): QaState =
  { ...s, receipt: Passing, proofQuoted: true, failureClass: NoFailure, repeatedSameSig: 0, circuitOpen: false }
```

### A passing receipt always has qualification, proof, and green prerequisites

```quint
pure def alwaysPassingNeedsQualificationAndProof(s: QaState): bool =
  s.receipt == Passing implies (s.qualification != Unqualified and s.proofQuoted and s.prereqs == PrereqsGreen)
```

### A passing receipt can never be entered while unqualified

```quint
pure def stepPassingNeverFromUnqualified(before: QaState, after: QaState): bool =
  after.receipt == Passing implies after.qualification != Unqualified
```

### A qualified story can reach a passing state

```quint
pure def sometimesPassing(s: QaState): bool =
  s.receipt == Passing and s.qualification == SeenRed and s.proofQuoted
```

## Story: Causal prerequisites and fail-closed invalidation

> As a maintainer, I want a failing prerequisite to block downstream stories and
> upstream or unowned edits to invalidate cached passes, so root causes surface
> first without stale cache hits.

### A prerequisite failure blocks downstream stories immediately

```quint
pure def canPrereqFail(s: QaState): bool =
  s.prereqs == PrereqsGreen and s.repairPhase == Idle

pure def prereqFail(s: QaState): QaState =
  { ...s, prereqs: PrereqFailed, receipt: Blocked, proofQuoted: false }

pure def canPrereqRecover(s: QaState): bool =
  s.prereqs == PrereqFailed

pure def prereqRecover(s: QaState): QaState =
  { ...s, prereqs: PrereqsGreen, receipt: Unverified, proofQuoted: false }
```

### An input or upstream evidence edit invalidates a passing receipt

```quint
pure def canInvalidate(s: QaState): bool =
  s.repairPhase == Idle and s.prereqs == PrereqsGreen and s.receipt == Passing

pure def invalidate(s: QaState): QaState =
  { ...s, receipt: Unverified, proofQuoted: false }
```

### A failed prerequisite always keeps the story blocked and idle

```quint
pure def alwaysPrereqFailureBlocksReceipt(s: QaState): bool =
  s.prereqs == PrereqFailed implies (s.receipt == Blocked and s.repairPhase == Idle)
```

### Downstream blocking is reachable

```quint
pure def sometimesBlockedByPrereq(s: QaState): bool =
  s.prereqs == PrereqFailed and s.receipt == Blocked
```

## Story: Failure classification and circuit breaker

> As an operator, I want environmental failures separated from deterministic
> failures and repeated identical failures to trip a circuit breaker, so repair
> never burns tokens on outages.

### Failures classify as deterministic or environmental and count toward the breaker

```quint
pure def canRecordFailure(s: QaState, cls: FailureClass): bool =
  s.prereqs == PrereqsGreen and cls != NoFailure and s.repairPhase == Idle

pure def recordFailure(s: QaState, cls: FailureClass): QaState =
  val nextCount = s.repeatedSameSig + 1
  {
    ...s,
    receipt: Failing,
    proofQuoted: false,
    failureClass: cls,
    repeatedSameSig: nextCount,
    circuitOpen: nextCount >= circuitThreshold
  }
```

### Environmental failures never enter repair

```quint
pure def alwaysEnvironmentalNeverRepairs(s: QaState): bool =
  s.failureClass == Environmental implies s.repairPhase == Idle
```

### An open circuit breaker always reflects threshold hits and stays out of active repair

```quint
pure def alwaysCircuitOpenBlocksRepair(s: QaState): bool =
  s.circuitOpen implies (s.repeatedSameSig >= circuitThreshold and s.repairPhase == Idle)
```

### Circuit breaker and environmental states are reachable

```quint
pure def sometimesCircuitOpen(s: QaState): bool =
  s.circuitOpen and s.receipt == Failing

pure def sometimesEnvironmentalNoRepair(s: QaState): bool =
  s.failureClass == Environmental and s.repairPhase == Idle
```

## Story: Verifier-pinned isolated repair

> As a repository owner, I want autonomous repair to respect review-only policies
> and reject any candidate patch that edits pinned specs, tests, or counterexamples.

### Repair policy can be chosen while idle

```quint
pure def canSetPolicy(s: QaState, p: RepairPolicy): bool =
  s.repairPhase == Idle

pure def setPolicy(s: QaState, p: RepairPolicy): QaState =
  { ...s, policy: p }
```

### Starting repair pins verifiers or routes review-only failures to human review

```quint
pure def canStartRepair(s: QaState): bool =
  s.prereqs == PrereqsGreen and s.receipt == Failing and s.repairPhase == Idle and s.failureClass == Deterministic and not(s.circuitOpen)

pure def startRepair(s: QaState): QaState =
  if (s.policy == ReviewOnly)
    { ...s, repairPhase: ReviewRequired, verifierPinned: false, verifierModified: false, recheckPassed: false }
  else
    { ...s, repairPhase: Snapshotted, verifierPinned: true, verifierModified: false, recheckPassed: false }
```

### A candidate patch is checked in a fresh worktree against pinned verifiers

```quint
pure def canProposeCandidate(s: QaState, touchedVerifier: bool): bool =
  s.repairPhase == Snapshotted and s.verifierPinned

pure def proposeCandidate(s: QaState, touchedVerifier: bool): QaState =
  { ...s, repairPhase: Verifying, verifierModified: touchedVerifier, recheckPassed: false }

pure def canVerifyCandidate(s: QaState, testsPassed: bool): bool =
  s.repairPhase == Verifying and s.verifierPinned

pure def verifyCandidate(s: QaState, testsPassed: bool): QaState =
  if (not(s.verifierModified) and testsPassed)
    { ...s, repairPhase: Verified, recheckPassed: true }
  else
    { ...s, repairPhase: Rejected, recheckPassed: false }

pure def canCloseRepair(s: QaState): bool =
  s.repairPhase == Verified or s.repairPhase == Rejected or s.repairPhase == ReviewRequired

pure def closeRepair(s: QaState): QaState =
  { ...s, repairPhase: Idle, verifierPinned: false, verifierModified: false, recheckPassed: false }
```

### A verified repair always kept its verifiers untouched and passed fresh recheck

```quint
pure def alwaysVerifiedPatchPreservesVerifiers(s: QaState): bool =
  s.repairPhase == Verified implies (s.verifierPinned and not(s.verifierModified) and s.recheckPassed and s.policy != ReviewOnly and s.failureClass == Deterministic)
```

### Review-only policies never enter active or verified repair phases

```quint
pure def alwaysReviewOnlyNeverRepairs(s: QaState): bool =
  s.policy == ReviewOnly implies (s.repairPhase != Snapshotted and s.repairPhase != Verifying and s.repairPhase != Verified)
```

### Active repair phases only exist for deterministic failures with pinned verifiers

```quint
pure def alwaysActiveRepairNeedsFailingDeterministic(s: QaState): bool =
  (s.repairPhase == Snapshotted or s.repairPhase == Verifying or s.repairPhase == Verified) implies
    (s.receipt == Failing and s.failureClass == Deterministic and s.verifierPinned and s.policy != ReviewOnly and s.prereqs == PrereqsGreen and not(s.circuitOpen))
```

### A candidate that tampered with a verifier is always rejected

```quint
pure def stepTamperedVerifierAlwaysRejects(before: QaState, via: str, after: QaState): bool =
  (before.repairPhase == Verifying and before.verifierModified and via == "verifyCandidate") implies after.repairPhase == Rejected
```

### Verified, rejected-tamper, and review-required repair outcomes are reachable

```quint
pure def sometimesVerifiedRepair(s: QaState): bool =
  s.repairPhase == Verified and not(s.verifierModified)

pure def sometimesRejectedTamper(s: QaState): bool =
  s.repairPhase == Rejected and s.verifierModified

pure def sometimesReviewRequired(s: QaState): bool =
  s.repairPhase == ReviewRequired and s.policy == ReviewOnly
```
