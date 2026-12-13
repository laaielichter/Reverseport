# Implementation plan

Reuse the local catalog and vendor adapters. Extract argument admission into one function shared by preflight and execution. Keep discovery summaries separate from schema exports. Make discovery available in compact mode so hidden local tools remain findable. Exercise the public CLI and shared dispatcher without a built engine.

REA engine synchronization is a separate migration: see the upstream assessment in the development documentation. These tools do not claim to implement that migration.
