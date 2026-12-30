# Go HTTP host scaffold

The original Go HTTP host scaffold is preserved in [commit `a96a953c7`](https://github.com/PseudoSky/adhd/tree/a96a953c7cdada7f6ed2646ad109488d22452803/packages/apigen/apigen-plugin-go-http). That snapshot contains the source, generator output, and TypeScript alias introduced in [PR #28](https://github.com/PseudoSky/adhd/pull/28).

Its target returns an empty file list and its layer passes calls through. The scaffold refers to the retired `@adhd/apigen-core` package. The preserved commit keeps the starting point available without registering it in Nx or exposing an npm package.

A future Go HTTP host needs to bind the current descriptor and generator interfaces, emit a Go server and dispatch code, and prove the generated service over HTTP in its consumer tests. The current plugin contract lives in [`apigen-core-client`](../../../packages/apigen/apigen-core-client/src/lib/plugin.ts).
