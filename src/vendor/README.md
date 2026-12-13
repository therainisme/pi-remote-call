Adapted from https://github.com/YuGiMob/pi-hashline-edit-pro (npm 7.2.0, MIT; see LICENSE).
Hashline parser, resolver, planner, checksums and curated alphabet are vendored here. Imports use explicit .ts paths; alphabet loads JSON via import.meta.url. Unused storage and allocation code and legacy array coercion are omitted; helpers are extracted subsets. Session allocation, transport and persistence are NOT shared with the upstream extension.
The match-isolation scan counts every occurrence but retains only the first violation, to bound memory on repeated identifiers.
