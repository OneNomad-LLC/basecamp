A Dockerfile app for the environment-variable tests (task 2.3). It declares `PLAIN_VAR` and `SECRET_VAR` as build args, prints both while building and while starting
(the secret must come out masked in the logs), and serves their run-time values at `/plain` and `/secret`. Listens on PORT; `/health` answers.
