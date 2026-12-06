# Contributing

## Branches

- `development` is where work lands. Start every feature or fix from it:
  ```sh
  git switch development && git pull
  git switch -c feature/<name>
  ```
- When the work is done, open a pull request into `development`. Merge it when CI is green, then delete the feature branch on GitHub and locally (`git branch -d feature/<name>`).
- `main` holds released code. Nothing is committed to it directly. A release promotes `development`: a pull request from `development` into `main`, merged when CI is green, then the tag on `main`. [docs/release.md](docs/release.md) has the steps.
