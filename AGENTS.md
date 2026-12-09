## Branches: GitHub flow

`main` is the only long-lived branch and always works. This repository has no
`develop` or release branches.

1. Branch from `main`, one branch per issue.
2. Open a pull request into `main` early. Put `Closes #<issue>` in its body.
3. Merge once the required checks pass and the change has been reviewed.
4. GitHub deletes the branch on merge.

The owner allows an agent to merge a pull request into `main` once the agent has
reviewed it and the required checks pass (2026-12-05).

Releasing and publishing need the owner's explicit approval.
