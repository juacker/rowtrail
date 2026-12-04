# GitHub Project reference (for agents)

- Project: https://github.com/users/juacker/projects/1 (number 1, owner juacker, node id `PVT_kwHOACy4ws4Bukrf`)
- Views: "All issues" (table), "Board", "Roadmap".

| Field | Field id | Options |
|---|---|---|
| Status | `PVTSSF_lAHOACy4ws4BukrfzhsoidI` | Backlog `db602a6e` · Ready `1f700b2f` · In progress `2e7f3498` · In review `ae0296fd` · QA `f837d119` · Done `5c92f651` |
| Phase | `PVTSSF_lAHOACy4ws4Bukrfzhsoixs` | M0 `a4f5cb21` · M1 `5944e8fe` · M2 `b820c05c` · M3 `be3b424e` · M4 `63e2a718` · M5 `f35ca09f` |
| Priority | `PVTSSF_lAHOACy4ws4Bukrfzhsoizw` | P0 `37d56e92` · P1 `8331c77f` · P2 `66f62095` |
| Size | `PVTSSF_lAHOACy4ws4Bukrfzhsoi0s` | S `4049cb5c` · M `8c9dab9c` · L `84c2bba9` · XL `39dd7ce3` |
| Area | `PVTSSF_lAHOACy4ws4Bukrfzhsoi34` | Backend `e157ebe8` · Frontend `0285ac66` · Infra `323dcb8a` · Docs `aafb3420` · QA `3990c5a0` |
| Start date | `PVTF_lAHOACy4ws4Bukrfzhsoi6c` | date |
| Target date | `PVTF_lAHOACy4ws4Bukrfzhsoi8U` | date |

Move an issue's status:
```sh
ITEM=$(gh project item-list 1 --owner juacker --format json -L 200 | jq -r '.items[] | select(.content.number==<N>) | .id')
gh project item-edit --project-id PVT_kwHOACy4ws4Bukrf --id "$ITEM" --field-id PVTSSF_lAHOACy4ws4BukrfzhsoidI --single-select-option-id <option-id>
```
