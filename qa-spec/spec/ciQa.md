# CI QA Gate & Credential Boundary

Formal model of the `unbrowse-core`-style CI QA architecture: split
no-credential vs. credentialed PR workflows, build-once sharded agent QA with
strict shard merging, PR-to-push tree reuse, journey coverage gating, and
guarded post-push autofix.

## Domain

### CI QA run state

```quint
type Trigger = PullRequest | Push | Nightly | Dispatch
type RepoTrust = SameRepo | ForkRepo
type CredMode = NoCred | AgentCred
type AutofixDecision = NoFix | GuardBlocked | PrOpened

type CiState = {
  trigger: Trigger,
  isDraft: bool,
  trust: RepoTrust,
  credMode: CredMode,
  securityTestPassed: bool,
  prTreeReused: bool,
  expectedShards: int,
  reportedShards: int,
  failedShards: int,
  duplicateOrExtra: bool,
  journeysCovered: bool,
  specSynced: bool,
  gateVerdict: bool,
  autofix: AutofixDecision,
  autofixTouchedForbidden: bool,
  autofixLoosenedCheck: bool
}
```

### Initial state and simulator bounds

```quint
pure val shardCount = 4

pure val initial: CiState = {
  trigger: PullRequest,
  isDraft: true,
  trust: ForkRepo,
  credMode: NoCred,
  securityTestPassed: false,
  prTreeReused: false,
  expectedShards: shardCount,
  reportedShards: 0,
  failedShards: 0,
  duplicateOrExtra: false,
  journeysCovered: false,
  specSynced: false,
  gateVerdict: false,
  autofix: NoFix,
  autofixTouchedForbidden: false,
  autofixLoosenedCheck: false
}

pure def alwaysShardCountsBounded(s: CiState): bool =
  0 <= s.reportedShards and s.reportedShards <= s.expectedShards and 0 <= s.failedShards and s.expectedShards == shardCount
```

## Story: Credential boundary on pull requests

> As a repository maintainer, I want draft and fork pull requests to run
> deterministic checks with zero credentials, and model credentials to be
> reachable only after the workflow security test passes on a ready same-repo
> branch.

### Starting a run resets credential, shard, reuse, and autofix state

```quint
pure def startRun(s: CiState, trigger: Trigger, isDraft: bool, trust: RepoTrust): CiState = {
  trigger: trigger,
  isDraft: if (trigger == PullRequest) isDraft else false,
  trust: if (trigger == PullRequest) trust else SameRepo,
  credMode: NoCred,
  securityTestPassed: false,
  prTreeReused: false,
  expectedShards: shardCount,
  reportedShards: 0,
  failedShards: 0,
  duplicateOrExtra: false,
  journeysCovered: false,
  specSynced: false,
  gateVerdict: false,
  autofix: NoFix,
  autofixTouchedForbidden: false,
  autofixLoosenedCheck: false
}
```

### Workflow security check must pass before any credential is granted

```quint
pure def canPassSecurityCheck(s: CiState): bool =
  not(s.securityTestPassed)

pure def passSecurityCheck(s: CiState): CiState =
  { ...s, securityTestPassed: true }

pure def canGrantAgentCred(s: CiState): bool =
  s.securityTestPassed and not(s.isDraft) and s.trust == SameRepo and s.credMode == NoCred

pure def grantAgentCred(s: CiState): CiState =
  { ...s, credMode: AgentCred }
```

### Drafts and forks never hold model credentials

```quint
pure def alwaysDraftOrForkNeverGetsCred(s: CiState): bool =
  (s.isDraft or s.trust == ForkRepo) implies s.credMode == NoCred

pure def alwaysCredRequiresSecurityTest(s: CiState): bool =
  s.credMode == AgentCred implies s.securityTestPassed
```

### Draft, fork, and ready same-repo credential modes are reachable

```quint
pure def sometimesDraftRunsNoCred(s: CiState): bool =
  s.trigger == PullRequest and s.isDraft and s.credMode == NoCred and s.securityTestPassed

pure def sometimesForkRunsNoCred(s: CiState): bool =
  s.trigger == PullRequest and s.trust == ForkRepo and s.credMode == NoCred and s.securityTestPassed

pure def sometimesAgentCredGranted(s: CiState): bool =
  s.credMode == AgentCred and not(s.isDraft) and s.trust == SameRepo
```

## Story: Sharded agent QA, journey coverage, and PR-tree reuse

> As a release engineer, I want parallel QA shards to pass only when every
> assigned check reports cleanly with full journey coverage, and pushes whose
> tree already passed on their PR to skip redundant reruns while nightly runs
> always re-execute.

### Pushes on the same repository may reuse an identical passing PR tree

```quint
pure def canReusePrPass(s: CiState, treeMatchesPr: bool, prChecksPassed: bool): bool =
  s.trigger == Push and s.trust == SameRepo and treeMatchesPr and prChecksPassed and not(s.prTreeReused)

pure def reusePrPass(s: CiState, treeMatchesPr: bool, prChecksPassed: bool): CiState =
  { ...s, prTreeReused: true }
```

### Shards report independently and journey coverage is checked explicitly

```quint
pure def canRecordShard(s: CiState, passed: bool, rogue: bool): bool =
  s.reportedShards < s.expectedShards and not(s.gateVerdict)

pure def recordShard(s: CiState, passed: bool, rogue: bool): CiState = {
  ...s,
  reportedShards: s.reportedShards + 1,
  failedShards: if (passed) s.failedShards else s.failedShards + 1,
  duplicateOrExtra: s.duplicateOrExtra or rogue
}

pure def canCheckJourneys(s: CiState, allCovered: bool): bool =
  not(s.gateVerdict)

pure def checkJourneys(s: CiState, allCovered: bool): CiState =
  { ...s, journeysCovered: allCovered }

pure def canCheckSpecSync(s: CiState, synced: bool): bool =
  not(s.gateVerdict)

pure def checkSpecSync(s: CiState, synced: bool): CiState =
  { ...s, specSynced: synced }
```

### Finalizing the gate requires security, spec sync, journey coverage, and either PR reuse or all clean shards

```quint
pure def canFinalizeGate(s: CiState): bool =
  not(s.gateVerdict) and s.securityTestPassed and s.journeysCovered and s.specSynced and
    (s.prTreeReused or (s.reportedShards == s.expectedShards and s.failedShards == 0 and not(s.duplicateOrExtra)))

pure def finalizeGate(s: CiState): CiState =
  { ...s, gateVerdict: true }
```

### PR reuse happens only on same-repo pushes, never nightly or dispatch

```quint
pure def alwaysReuseOnlyOnSameRepoPush(s: CiState): bool =
  s.prTreeReused implies (s.trigger == Push and s.trust == SameRepo)
```

### A green gate always implies spec sync, journey coverage, and complete clean shards or verified PR reuse

```quint
pure def alwaysGateRequiresSpecSynced(s: CiState): bool =
  s.gateVerdict implies s.specSynced

pure def alwaysGateRequiresCompleteCleanShardsOrReuse(s: CiState): bool =
  s.gateVerdict implies (
    s.securityTestPassed and s.journeysCovered and s.specSynced and
      (s.prTreeReused or (s.reportedShards == s.expectedShards and s.failedShards == 0 and not(s.duplicateOrExtra)))
  )
```

### Both full sharded gate passes and push PR-tree reuse are reachable

```quint
pure def sometimesGatePassedWithAllShards(s: CiState): bool =
  s.gateVerdict and not(s.prTreeReused) and s.reportedShards == shardCount

pure def sometimesPrReusedOnPush(s: CiState): bool =
  s.gateVerdict and s.prTreeReused and s.trigger == Push
```

## Story: Guarded post-push autofix

> As a maintainer, I want failed branch pushes to open an autofix PR only when
> the guard proves no protected files were touched and no check or assertion was
> loosened.

### Autofix runs only on same-repo pushes and is gated by the diff guard

```quint
pure def canRunAutofixGuard(s: CiState, touchedForbidden: bool, loosenedCheck: bool): bool =
  s.trigger == Push and s.trust == SameRepo and s.autofix == NoFix

pure def runAutofixGuard(s: CiState, touchedForbidden: bool, loosenedCheck: bool): CiState = {
  ...s,
  autofixTouchedForbidden: touchedForbidden,
  autofixLoosenedCheck: loosenedCheck,
  autofix: if (touchedForbidden or loosenedCheck) GuardBlocked else PrOpened
}
```

### An opened autofix PR never touched protected files or loosened checks

```quint
pure def alwaysAutofixNeverLoosensOrTouchesForbidden(s: CiState): bool =
  s.autofix == PrOpened implies (s.trigger == Push and s.trust == SameRepo and not(s.autofixTouchedForbidden) and not(s.autofixLoosenedCheck))
```

### Both blocked and opened autofix outcomes are reachable

```quint
pure def sometimesAutofixBlocked(s: CiState): bool =
  s.autofix == GuardBlocked

pure def sometimesAutofixOpened(s: CiState): bool =
  s.autofix == PrOpened
```
