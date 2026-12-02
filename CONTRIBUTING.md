# Contributing to Ark

Thank you for contributing to Ark. This page covers how to propose, build, and submit a change. The detailed engineering rules are in [Contributor standards](https://mckinsey.github.io/agents-at-scale-ark/developer-guide/contributor-standards).

## Ways to contribute

- **Report a bug**: search [existing issues](https://github.com/mckinsey/agents-at-scale-ark/issues) first, then open one with the bug report form. Comment on an existing issue instead of opening a duplicate.
- **Report a security vulnerability**: do not open a public issue. Use [GitHub Private Vulnerability Reporting](https://github.com/mckinsey/agents-at-scale-ark/security/advisories/new). See [SECURITY.md](SECURITY.md).
- **Propose a feature**: open an issue with the feature request form describing the need and the proposed behavior.
- **Fix a bug or build a feature**: see [Submit a change](#submit-a-change).
- **Improve the docs**: docs changes are often the easiest first contribution. Run `make docs` and open `http://localhost:3000` to preview.
- **Review pull requests**: reviews from the community are welcome.

## Code of conduct

We enforce a [Code of Conduct](./CODE_OF_CONDUCT.md). By participating you agree to follow it.

## Submit a change

1. **Start with an issue.** For anything beyond a typo or small docs fix, open or find an issue and wait for a maintainer to mark it `accepted` or `help wanted` before you start. This avoids work on changes we can't merge. Larger changes need a design discussion in the issue first.
2. **Fork and branch.** Branch from `main`. Never commit to `main`.
3. **Set up your environment.** Install the [pre-commit](https://pre-commit.com/) hooks and the sign-off hook:

   ```bash
   python -m pip install pre-commit
   pre-commit install
   make sign-off
   ```

4. **Make the change.** Follow the [Contributor standards](https://mckinsey.github.io/agents-at-scale-ark/developer-guide/contributor-standards). Keep the PR to one concern and link the issue.
5. **Run lint and tests in every directory you touched.** Both must pass before you open the PR.

   | Area | Lint | Test |
   |------|------|------|
   | `ark/` (Go controller) | `make lint` | `make test` |
   | `services/ark-broker/` | `make lint` | `make test` |
   | `services/ark-dashboard/ark-dashboard/` | `npm run lint` | `npm run test` and `npm run build` |
   | `tools/ark-cli/` | `npm run lint` | `npm test` |
   | `services/ark-api/` | n/a | `make ark-api-test` |
   | `docs/` | n/a | `npm run build` |

   If `golangci-lint` rejects the local Go version, run `gofumpt -l .` as a minimum. CI runs the full linter.
6. **Open the pull request.** Fill in the template. The title must follow [conventional commits](#commit-and-pull-request-titles).
7. **Respond to review.** Push fixes as new commits. A maintainer squashes on merge.

## Commit and pull request titles

PR titles must use conventional commit format. This drives versioning and release notes, and the `validate_pr_title` workflow enforces it.

| Type | Use for | Release effect |
|------|---------|----------------|
| `feat` | New feature | Minor version |
| `fix` | Bug fix | Patch version |
| `docs` | Documentation | None |
| `refactor` | Code change without behavior change | None |
| `test` | Tests | None |
| `perf` | Performance | Patch version |
| `build`, `ci`, `chore` | Tooling and maintenance | None |

Mark breaking changes with `!` after the type (`feat!:`) or a `BREAKING CHANGE:` line in the commit body.

## Developer Certificate of Origin

All commits must be signed off under the [Developer Certificate of Origin](https://developercertificate.org/). It certifies that you wrote the contribution or have the right to submit it.

```bash
git commit -s -m "fix: handle empty tool list"
```

The `Signed-off-by` name and email must match the commit author. `make sign-off` installs a `commit-msg` hook that adds the line automatically. To fix the latest unsigned commit:

```bash
git commit --amend --signoff --no-edit
```

## AI-assisted contributions

You may use AI tools. You are accountable for every line you submit.

- Disclose AI assistance in the PR description.
- Run and read your change before you open the PR. Do not leave the first review to maintainers.
- Be able to explain every change. Maintainers close PRs where the author cannot.
- Respond to review comments yourself.

## Pre-commit hooks

The repository ships a [pre-commit](https://pre-commit.com/) configuration for formatting, validation, Terraform checks, and Gitleaks secret scanning. Run it across the repository at any time:

```bash
pre-commit run --all-files
```

## License

Contributions are made under the Agents At Scale [license](./LICENSE).
