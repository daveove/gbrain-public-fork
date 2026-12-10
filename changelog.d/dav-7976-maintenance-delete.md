### Added

- `gbrain pages maintenance-delete <page-id> --source <id> --expected-revision <rev> --reason <text>` soft-deletes one page with no file on an unbound source, where `gbrain delete` refuses `owner_unavailable`. It writes a receipt row and a restore row. `gbrain pages maintenance-restore` undoes it. It changes no setting, binding or other source, and is local CLI only (DAV-7976).
