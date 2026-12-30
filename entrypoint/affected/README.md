# @adhd/affected

**Run only the tests needed to verify each change, wherever you make it.** Add `@adhd/affected` to your project and keep using `npm test`. It figures out what needs rechecking, records what passed, and stores verified passes as receipts the next run can reuse across worktrees, compatible environments, and CI. The target is **70% fewer test case runs**.

> **Design preview.** The private scaffold supports `--help` and `--version`. The examples show the planned Node 24 and Vitest workflow. For the commands available today, see [Build the scaffold](#build-the-scaffold).

- **Use the same command after every change.** `affected` picks the tests for you after a code edit or dependency upgrade.
- **Rerun one case inside a test file** when that’s all the change affects.
- **Keep the passes you already proved.** Receipts can travel with your commit and be reused by another worktree, machine, or CI runner when the inputs still match.
- **Run 5 cases instead of 20** in the [worked example](#verify-committed-receipts-in-github-actions), a 75% reduction across local testing and CI.

An agent changes a pricing rule. Five cases are in scope. A follow-up edit touches one of those cases. `affected` can run it and verify the four other passes against the current inputs. When the agent commits, the hook validates the staged tree and puts its receipts in that same commit. CI verifies them against the PR merge checkout.

```text
$ npm test
affected: 5 required · 1 run fresh · 4 verified prior passes
```

_Illustrative output for a qualified Vitest lane._

[Workflow](#before-and-after) · [Quickstart](#quickstart) · [Default npm scripts](#make-affected-your-default-test-command) · [Commit receipts](#commit-the-receipt-with-the-code) · [GitHub Actions](#verify-committed-receipts-in-github-actions) · [Evidence](#what-the-prototypes-demonstrated)

## Before and after

### Before · Full local and PR runs

```mermaid
sequenceDiagram
    actor Dev as Developer or agent
    participant Local as Worktree
    participant Tests as Vitest
    participant CI as Required PR check

    Dev->>Local: Stage edit and run npm test
    Local->>Tests: Run all 10 cases
    Tests-->>Dev: Return local result
    alt Local tests pass
        Dev->>Local: Commit and push the code
        Local->>CI: Trigger the ordinary PR check
        CI->>CI: Check out merge result and install dependencies
        CI->>Tests: Run all 10 cases on the merge checkout
        Tests-->>CI: Return 10 fresh results
        CI-->>Dev: Report the required check
    else Local tests fail
        Dev->>Local: Fix the failure before pushing
    end
```

### After · Staged tests and verified receipts

```mermaid
sequenceDiagram
    actor Dev as Developer or agent
    participant Local as Worktree and hook
    participant Tests as Vitest
    participant CI as Protected PR check

    Dev->>Local: Stage edit and commit
    Local->>Local: Plan against the staged tree
    Local->>Tests: Approved harness runs 5 required cases
    Tests-->>Local: Return observed results
    alt Staged validation passes
        Local->>Local: Attest passes and stage unit.json
        Local-->>Dev: Commit contains code and receipt
        Dev->>Local: Push commit
        Local->>CI: Deliver code and receipt in Git
        CI->>CI: Check out merge result and install dependencies
        CI->>CI: Replan and verify committed receipts
        alt All 5 passes match current inputs
            CI->>CI: Reuse 5 passes and run 0 cases
        else Some evidence is stale, missing, or untrusted
            CI->>Tests: Run uncovered cases or widen as needed
            Tests-->>CI: Return fresh results
        end
        CI-->>Dev: Report the reconciled required check
    else Staged validation fails
        Local-->>Dev: Block the commit
    end
```

## Quickstart

Once a reviewed release is available, set `AFFECTED_VERSION` to that release. In an existing Vitest project, install from a known-good checkout and inspect the first plan alongside the repo’s ordinary tests.

```sh
npm install --save-dev --save-exact "@adhd/affected@$AFFECTED_VERSION"
npm exec -- affected init
npm exec -- affected why
npm test
```

The standalone `npm test` supplies your comparison before you switch scripts. Populate the catalog through a qualified adapter run or an explicitly recorded report. Once the lane qualifies, seed the catalog with a managed run. A fresh catalog can require a full run to learn the inventory.

```sh
npm exec -- affected run --adapter vitest
```

### Inspect a change

`affected` learns from TypeScript resolution, test discovery, and qualified runtime observations. You don’t maintain a file-to-test map. `why` traces a changed input to the cases that can observe it, including individual cases inside the same spec where the evidence supports that precision. Shared setup or uncertain dependencies can require a broader run.

```sh
npm exec -- affected why
npm exec -- affected status --output raw --filter '*.test.ts'
```

```text
change: src/pricing.ts#roundDiscount
affects:
  src/cart.ts#total
    tests/cart.test.ts › rounds a member discount [run]
```

| Output  | Use it for                                                                |
| ------- | ------------------------------------------------------------------------- |
| `raw`   | Sorted, newline-delimited files with fresh work.                          |
| `nul`   | Piping file paths safely when names contain whitespace or newlines.       |
| `json`  | The full plan with case identities, receipt origins, and scope decisions. |
| `patch` | Previewing graph, inventory, and receipt eligibility changes.             |

File projections show where fresh work lives. `status` and `why` are read-only, and a required check needs a reconciled verdict from `run` or `reconcile`. Inspection can use the filesystem and catalog without a runner installed, and Git is optional for the core commands.

## Make affected your default test command

Keep the commands your developers and agents already use. Replace `unit` with the configured Vitest project in your repo.

**Before · `package.json`**

```json
{
  "scripts": {
    "test": "vitest run",
    "test:unit": "vitest run --project unit"
  }
}
```

**After · `package.json`**

```json
{
  "scripts": {
    "test": "affected run --adapter vitest",
    "test:unit": "affected run --adapter vitest --project unit",
    "test:full": "vitest run",
    "setup:hooks": "git config --local core.hooksPath .githooks"
  }
}
```

Every normal `npm test` and `npm run test:unit` now enters the planner. The adapter calls Vitest directly. After the switch, use `npm run test:full` for the independent comparison or to run the full suite on demand.

## Commit the receipt with the code

Enable the versioned hook once per clone with `npm run setup:hooks`. If the repo has a hook manager, enroll the same staged-validation step there.

```text
$ git add src/pricing.ts
$ git commit -m "Fix discount rounding"
affected: 5 required · 5 run fresh
affected: staged .affected/receipts/unit.json

$ git show --name-only --format=oneline HEAD
<commit> Fix discount rounding
src/pricing.ts
.affected/receipts/unit.json

$ git push
```

The checked code and its evidence travel in the same commit. The approved receipt path is excluded from the tested input set under the same protected policy at both ends. Receipt eligibility uses the tested inputs, so the receipt can be issued before Git assigns the commit SHA.

<details>
<summary>Pre-commit hook and staged validation contract</summary>

**After · `.githooks/pre-commit`**

```sh
#!/bin/sh
set -eu
exec ./scripts/affected/validate-staged
```

The repo supplies `validate-staged` as an integration wrapper. Make the hook executable and use the ordinary add-then-commit flow.

1. Materialize the active Git index, including `GIT_INDEX_FILE` when present, and run validation against the staged tree. Unstaged edits stay in the worktree. Handle or reject special partial-commit modes before staging evidence.
2. Block failed or incomplete validation. For CI reuse, an approved harness attests the passes outside candidate-controlled code. It must run in a lane compatible with the recipient.
3. On success, stage only `.affected/receipts/unit.json` and recheck the staged inputs. When carrying a pass, preserve its original execution ID and signature.

The sample path is for one receipt stream. Give concurrent PR streams distinct approved receipt paths so independent changes can merge. The hook and verifier must agree on which paths are excluded from the input fingerprint.

[Git pre-commit hooks](https://git-scm.com/docs/githooks#_pre_commit)

</details>

## Verify committed receipts in GitHub Actions

Keep your existing `pull_request` trigger, dependency installation, required check, and other gates. The protected check reads the receipt from the merge checkout’s Git tree and computes the required cases for the whole PR against its base. For each prior pass, it checks the case identity, tracked inputs and setup, approved producer, and runtime compatibility. It executes whichever cases remain uncovered. A new base-branch change can invalidate a receipt even if the PR never edited that input.

| Same ten-case suite                                | Ordinary suite, local + CI | Affected, local + CI |
| -------------------------------------------------- | -------------------------: | -------------------: |
| First edit reaches five cases                      |           10 + 10 = **20** |        5 + 0 = **5** |
| Follow-up changes one case’s inputs                |           10 + 10 = **20** |        1 + 0 = **1** |
| Main changes one of the five inputs before CI runs |           10 + 10 = **20** |        5 + 1 = **6** |

These are illustrative fresh case executions. The zero-fresh CI examples assume approved receipts from a compatible environment. Every current required case still has to be accounted for.

<details>
<summary>Before and after · full GitHub Actions workflows</summary>

**Before · `.github/workflows/test.yml`**

```yaml
name: Tests
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: '24.11.1'
          package-manager-cache: false
      - run: npm ci
      - run: npm test
```

**After · protected `.github/workflows/test.yml`**

```yaml
name: Tests
on:
  pull_request:
    branches: [main]
permissions:
  contents: read
jobs:
  test:
    runs-on: ubuntu-24.04
    steps:
      - uses: actions/checkout@v7
        with:
          path: candidate
          persist-credentials: false
      - uses: actions/checkout@v7
        with:
          ref: ${{ github.event.pull_request.base.sha }}
          path: trusted-base
          persist-credentials: false
      - uses: actions/setup-node@v7
        with:
          node-version: '24.11.1'
          package-manager-cache: false
      - name: Verify committed receipts and run remaining tests
        run: |
          bash trusted-base/.ci/affected/validate-pr \
            "$GITHUB_WORKSPACE/candidate" \
            "$GITHUB_WORKSPACE/trusted-base"
```

The first checkout is the merge candidate. The second supplies the PR base and the pinned policy and verifier. The enrolled `validate-pr` wrapper prepares an isolated candidate install and execution environment, then reconciles reports from the protected side. Use a protected required workflow, such as an organization ruleset tied to a trusted workflow definition. Candidate scripts need a separately permissioned sandbox with no signing, verifier-write, or publication authority. Pin action and tool revisions for your deployment.

The wrapper supplies the trusted `AFFECTED_BIN`, protected `AFFECTED_TRUST_POLICY`, and `base` and `candidate` locations. The CLI portion is shown below. It reads the tracked receipt from the tested Git blob. With no receipt, the check executes the uncovered obligations. A dependency-upgrade lane also needs verified old resolution evidence or an isolated base install. Unclear boundaries widen the run.

```bash
set -euo pipefail

base_manifest="$RUNNER_TEMP/affected-base.json"
bundle="$RUNNER_TEMP/affected-unit.json"
receipt_path='.affected/receipts/unit.json'

"$AFFECTED_BIN" snapshot --root "$base" --output json > "$base_manifest"
args=(run --root "$candidate" --adapter vitest --baseline "$base_manifest"
      --trust-policy "$AFFECTED_TRUST_POLICY" --output json)
if git -C "$candidate" cat-file -e "HEAD:$receipt_path" 2>/dev/null; then
  git -C "$candidate" show "HEAD:$receipt_path" > "$bundle"
  args+=(--bundle "$bundle")
fi
"$AFFECTED_BIN" "${args[@]}"
```

An Ubuntu check needs a compatible Linux receipt producer for the zero-fresh path. A regular macOS pass triggers fresh work on that Ubuntu lane unless equivalence has been qualified. Hosted hook-to-PR reuse remains an acceptance test for this design preview.

[GitHub PR merge checkout](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#how-the-merge-branch-affects-your-workflow) · [Protected required workflows](https://docs.github.com/en/code-security/how-tos/secure-at-scale/configure-organization-security/configure-specific-tools/enforce-dependency-review)

</details>

## Upgrade dependencies with the same workflow

The proposed dependency adapter compares the old and current installed resolution. It follows a changed package instance through its consumers, including transitive packages and optional imports that became available or disappeared. Each case with a changed dependency footprint runs fresh. Other eligible passes can carry.

| Planned proof case                                  | Fresh out of ten | Prior passes verified |
| --------------------------------------------------- | ---------------: | --------------------: |
| Update a direct package used by two cases           |                2 |                     8 |
| Add or remove an optional package used by one case  |                1 |                     9 |
| Update a transitive package with one consuming case |                1 |                     9 |
| Change a shared test transformer                    |               10 |                     0 |

The comparison is a full ten-case run on each candidate. These are acceptance targets for the dependency-upgrade feature. Migration and browser UAT dependency tracking also require separate qualification and use fresh execution in the initial policy.

## What the prototypes demonstrated

| Evidence             | Observed result                                                                                                                                                                       |
| -------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Case-level selection | A Git-free fixture ran five affected cases through three source files. A one-case correction ran fresh once and reused four original passes.                                          |
| Portable receipts    | All 18 local replay scenarios matched independent full Vitest runs, including a deliberately failing case. A compatible clean checkout ran zero of five cases with verified receipts. |
| Paired ADHD sessions | Native `vitest run --since-last-run` was faster on all 40 edited checkpoints. For eight unchanged repeats, prototype p50 was 0.262 s and native p50 was 0.746 s.                      |

The timing result is specific to the measured local workload. The portability replay demonstrates where a receiving checkout can avoid duplicate execution. Hosted wall time and worker savings still need measurement. [Vitest affected-test guide](https://main.vitest.dev/guide/recipes/affected-tests)

## Build the scaffold

From the ADHD workspace root:

```sh
npx nx build affected
node entrypoint/affected/dist/cli.js --help
node entrypoint/affected/dist/cli.js --version
```

Validation commands exit `2` until the planner and runner adapter are implemented.
