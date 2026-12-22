# Efficiency live checks

Live measurements of Solana transaction and RPC practices, on devnet only. Each practice is a set of settings for one
sending engine (`lib/engine.mjs`), so a race compares practices and not coding style. `races/index.mjs` holds the races
and the winning rule, written before the runs. Every reported outcome is checked against the chain afterwards.
Each run stops unless the network's genesis hash is devnet's.

## License

Built on Sentinel. <https://sentinel.co>

[Sentinel dVPN License](LICENSE). Third-party packages keep their own licenses: see [CREDITS.md](CREDITS.md).
