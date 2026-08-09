# Contributing

Keep changes small, tested, and documented. Before opening a pull request run:

    npm run check

New delivery-state behavior should include tests for success, retry, and
terminal failure semantics. Avoid adding dependencies when the Node platform
already supplies the required capability.
