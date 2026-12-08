#!/usr/bin/env node
// Compatibility entry only. No transfer, prune, or implicit default action.
import { legacyIndexCLI } from './local-index.mjs'
process.exitCode = legacyIndexCLI(process.argv)
