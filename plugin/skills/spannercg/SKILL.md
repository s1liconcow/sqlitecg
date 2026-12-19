---
name: spannercg
description: Explore code, trace calls, and inspect changes across local SQLiteCG projects and downloaded indexes.
---

Use `spannercg_list_repos` to identify local graphs. Pass a repository ID as `repo` when working outside a checkout or switching projects. Use `spannercg_explore` for a question or a set of symbols, `spannercg_node` to inspect a specific symbol or file, and `spannercg_callers` to follow dependencies. The equivalent CLI is `sqlitecg explore --repo <id> "<query>"`.

A snapshot may omit source or predate local changes. Check the revision with `sqlitecg status --repo <id>`. Read the working copy before editing. When an index is unavailable, use normal file tools.
