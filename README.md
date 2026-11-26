# CSDonDLT Merkle Proof Verifier

Verify a securities holdings record against a Merkle root published in the
on-chain `MerkleRootRegistry`. Paste a proof JSON from the investor app or
`merkle-service`. The Node.js server reads the root for the proof's snapshot
timestamp via `POST /api/root`, and the browser verifies the proof locally.

The result shows the wallet, ISIN, balance and snapshot covered by the proof.
If the JSON includes a root that differs from the one on-chain, the verifier
warns you and checks the proof against the on-chain root.

The application, including the page, styles, proof verification and RPC
handling, lives in [`src/verifier.tsx`](src/verifier.tsx). The build creates
`dist/server.js` and `dist/browser.js` from that source.

## Run locally

Use Node.js 20.12 or newer and npm. From the project directory, create
`.env` from [`.env.template`](.env.template) if you do not already have one.

```bash
cp -n .env.template .env
```

In PowerShell, use:

```powershell
if (-not (Test-Path .env)) { Copy-Item .env.template .env }
```

Fill in the RPC URL, registry address and chain ID, then run:

```bash
npm ci --include=dev
npm run build
npm start
```

Open [http://localhost:5273](http://localhost:5273). The install command includes
`esbuild`, which is required to build the application. After editing
`.env`, restart the server with `npm start`. Rebuild only after changing
the source or build settings.

## Configuration

Set `RPC_URL`, `MERKLE_REGISTRY_ADDRESS` and `CHAIN_ID` for the same chain.
Use only the URL as the value of `RPC_URL`. Environment variables set in the
shell take precedence over `.env`. If you correct the file and still see
the old RPC URL, run `unset RPC_URL` in the Linux shell before restarting.

### Sepolia example

Use the registry address for your deployment. The example below uses the
CSDonDLT Sepolia address configured for this verifier.

```dotenv
RPC_URL=https://ethereum-sepolia-rpc.publicnode.com
MERKLE_REGISTRY_ADDRESS=0x6C8F4B58A9036ba3f074BeD3152624e22b4c9F05
CHAIN_ID=11155111
CHAIN_NAME=Sepolia
CHAIN_LABEL="Ethereum Sepolia"
EXPLORER_ADDRESS_URL=https://sepolia.etherscan.io/address/{address}
```

Keep `{address}` literally in `EXPLORER_ADDRESS_URL`. The app substitutes
`MERKLE_REGISTRY_ADDRESS` and makes the **Root registry** address clickable.

| Variable | Purpose |
| --- | --- |
| `RPC_URL` | HTTP(S) RPC endpoint. The server keeps this value private. |
| `MERKLE_REGISTRY_ADDRESS` | Deployed `MerkleRootRegistry` contract address. |
| `CHAIN_ID` | Chain ID, such as `11155111` for Sepolia or `1337` for a local Besu network configured with that ID. |
| `CHAIN_NAME` | Optional name used by the RPC client. |
| `RPC_AUTH_HEADER` | Optional full `Authorization` header, such as `Bearer YOUR_TOKEN`. Takes precedence over Besu login. |
| `BESU_USERNAME`, `BESU_PASSWORD` | Optional private Besu credentials. The server renews the login token automatically. |
| `CHAIN_LABEL`, `SOURCE_NETWORK_LABEL` | Optional labels for the root network and the source network. |
| `EXPLORER_ADDRESS_URL` | Optional HTTP(S) explorer URL template containing `{address}`. |
| `SOURCE_CODE_URL` | Optional HTTP(S) repository URL shown under **Source code**. |
| `PORT` | HTTP server port. Defaults to `5273`. |
| `GIT_SHA` | Optional commit SHA. Its first seven characters appear next to the package version. |

Keep RPC credentials in `.env` or in the deployment environment. Commit
the template with empty credential fields.

## Verify a proof

1. Download a proof from the investor app or request one from
   `merkle-service` with `POST /proofs`.
2. Paste the JSON into the verifier and select **Verify**.
3. Check the wallet, ISIN, balance and snapshot in the result.

Changing the balance in a valid proof should make verification fail. A snapshot
without a published root displays **No root anchored at that timestamp**.
To generate a sample proof, run `npm run gen-sample-proof` and publish its printed
root to your test registry before verifying it.

The leaf uses OpenZeppelin's `StandardMerkleTree` encoding for
`(ISIN, wallet, balance)` with Solidity types `(string, address, uint256)`.
The registry ABI in [`src/verifier.tsx`](src/verifier.tsx) defines
`getRootAt(uint256)` and the `RootNotFound` error.

## Development and Docker

| Command | Purpose |
| --- | --- |
| `npm run dev` | Build and start the app. Run it again after editing the source. |
| `npm run build` | Build the Node.js and browser bundles. |
| `npm start` | Start the built server. |
| `npm test` | Run the test suite. |
| `npm run typecheck` | Check TypeScript types. |
| `npm run gen-sample-proof` | Generate a sample proof and its root. |

The Compose files use an external Docker network named `besu-network`.
Create it once if needed. Set the RPC and registry configuration in
`.env` and use an RPC URL reachable from inside the container.

```bash
docker network create besu-network
docker compose --env-file .env -f docker-compose-local.yml -f docker-compose-base.yml up --build
```

Compose exposes the verifier at [http://localhost:5273](http://localhost:5273).
