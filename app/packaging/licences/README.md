# Licence texts the bundled software does not carry

The engine bundle's Python build and the `psycopg-binary` wheel link native libraries whose
licence texts are not inside the bundle. `scripts/notices.mjs` puts these texts into
`THIRD_PARTY_NOTICES.txt`; `native-components.json` says which library uses which file, at
which version, and where each text came from. Fetched 2026-12-25; `tests/unit/packaging.test.ts` checks each
file against the SHA-256 recorded there.

- `pbs-*.txt`: from python-build-standalone at tag `20261215` (the repository root's
  `LICENSE.<name>.txt`, the texts it ships in its full archives).
- `postgresql-18.7-COPYRIGHT.txt`: `COPYRIGHT` from postgres/postgres at `REL_18_7`.
- `krb5-1.22.2-NOTICE.txt`: `NOTICE` from krb5/krb5 at `krb5-1.22.2-final`.
- `openldap-2.6.16-LICENSE.txt`: `LICENSE` from openldap/openldap at `OPENLDAP_REL_ENG_2_6_16`.
- `cyrus-sasl-2.1.26-COPYING.txt`: `COPYING` from cyrusimap/cyrus-sasl at `cyrus-sasl-2.1.26`.
- `e2fsprogs-1.42.9-com_err.txt`: the licence header of `lib/et/com_err.c`, tytso/e2fsprogs at `v1.42.9`.
- `LGPL-2.1.txt`: the GNU LGPL 2.1, as `COPYING.LIB` in besser82/libxcrypt at `v4.1.1`.

Texts for bundled npm packages that ship none (`licence-overrides.json`, which records each
file's source and SHA-256):

- `lumino-LICENSE.txt`, `react-LICENSE.txt`, `msgpackr-extract-LICENSE.txt`,
  `tootallnate-once-LICENSE.txt`, `resolve-package-path-LICENSE.txt`: each project's `LICENSE`,
  from its repository at the commit or tag given there.
- `slate-LICENSE.txt`, `plate-LICENSE.txt`, `jotai-x-LICENSE.txt`, `zustand-x-LICENSE.txt` (fetched
  2026-12-28, for the document editor of decision 0025): Slate's `License.md` (slate, slate-dom,
  slate-react, slate-hyperscript), Plate's `LICENSE` (@udecode/react-hotkeys, a package of that
  repository), and the `LICENSE` of jotai-x and of zustand-x, each at the commit of the release used.
- `spdx-MIT.txt`, `spdx-OFL-1.1.txt`: the standard texts from spdx/license-list-data, for
  `use-composed-ref`, `lazy-val` and `font-awesome`, which declare these licences but carry no text
  (nor do their repositories).
