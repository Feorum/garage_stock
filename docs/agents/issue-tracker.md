# GitHub Issues

Track issues and specs in [Feorum/garage_stock](https://github.com/Feorum/garage_stock/issues). Confirm the repo with `gh repo view --json nameWithOwner` and use the explicit repo target for writes.

## Working with issues

- Create an issue with `gh issue create --repo Feorum/garage_stock --title "..." --body-file <file>`. Apply the [triage label](triage-labels.md) required by the workflow.
- Read the issue and comments with `gh issue view <number> --repo Feorum/garage_stock --json number,title,body,labels,comments`.
- List issues with `gh issue list --repo Feorum/garage_stock` and the relevant state or label filters.
- Update labels with `gh issue edit <number> --repo Feorum/garage_stock --add-label <label>` or `--remove-label <label>`.
- When a specification comes from an existing issue, attach its tickets as sub-issues. Use `gh api --method POST repos/Feorum/garage_stock/issues/<parent>/sub_issues -F sub_issue_id=<child-db-id>`.
- Add a native dependency for each blocking issue. Use `gh api --method POST repos/Feorum/garage_stock/issues/<child>/dependencies/blocked_by -F issue_id=<blocker-db-id>`. Read a database ID with `gh api repos/Feorum/garage_stock/issues/<number> --jq .id`.
- List the native blockers with `gh api repos/Feorum/garage_stock/issues/<number>/dependencies/blocked_by`. A ticket is unblocked when every blocker is closed. If native dependencies are unavailable, put the issue references in a `Blocked by` section.
- When resolving a ticket, add a comment with the outcome and then close it.

## Pull requests as a triage surface

**PRs as a request surface: no.**

GitHub shares issue and pull request numbers. If a number is ambiguous, check it with `gh pr view` and `gh issue view`.
