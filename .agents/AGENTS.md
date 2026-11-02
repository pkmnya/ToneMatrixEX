# ToneMatrixEX Agent Rules

- **Post-Modification Testing**: After making any code modifications to this project, you MUST run `npm run build` to verify that there are no TypeScript compilation errors or build failures. Do not skip this step, as strict typing is enforced.
- **Git Commit Policy**: DO NOT automatically commit code using `git commit` after making changes. Wait for the user to manually review and commit the changes themselves.
- **Desktop Asset Policy**: NEVER delete or modify `public/pm` source files to prepare a desktop build. The repaired `npm run build:desktop` uses Vite desktop mode to exclude the showcase from the output while preserving source music and `public/samples`. Do not reintroduce source-directory cleanup in scripts, Vite plugins, or CI; verify source-file preservation when changing the packaging flow.
