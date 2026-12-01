# Image runtime notices

Sancho uses sharp 0.35.5, Copyright Lovell Fuller and contributors, under Apache-2.0.
The app build copies the complete license from the installed sharp package as `sharp-LICENSE.txt`.
Source: https://github.com/lovell/sharp/tree/v0.35.5

The macOS image decoder dynamically links the upstream prebuilt libvips shared
library from `@img/sharp-libvips-darwin-arm64` 1.3.4 (libvips 8.18.7).
The package declares LGPL-3.0-or-later and includes additional libraries under
the terms listed in its upstream README. Those notices, the original package
metadata and exact dependency versions are copied alongside this file during
the build. These libraries retain their respective licenses and copyrights;
Sancho's own license designation does not replace them.

The GPL-3.0 and LGPL-3.0 license texts are included in this directory. The build
uses unmodified upstream prebuilt libraries; macOS distribution signing does
not change their source code or algorithms. Their dynamic libraries remain
separate in `app.asar.unpacked/node_modules/@img/` and are not compiled into
Sancho's JavaScript. No Sancho term is intended to restrict modification of
these libraries or reverse engineering for debugging such modifications to
the extent allowed by their applicable licenses.

Upstream package, sources, dependency download versions and build scripts:

- https://github.com/lovell/sharp-libvips/tree/v1.3.4
- https://github.com/lovell/sharp-libvips/releases/tag/v1.3.4
- https://github.com/libvips/libvips/tree/v8.18.7
- https://github.com/lovell/sharp-libvips/blob/v1.3.4/THIRD-PARTY-NOTICES.md

Use the upstream build scripts for a compatible platform/architecture and
library ABI when rebuilding a replacement. The native sharp module is also
kept separate under `app.asar.unpacked/node_modules/`. A locally modified app
copy may require local re-signing; no original developer signing secret is
needed to build a local unsigned copy. Sancho's local build script supports
unsigned development builds; production releases require Developer ID signing.

License text sources:
https://www.gnu.org/licenses/gpl-3.0.txt
https://www.gnu.org/licenses/lgpl-3.0.txt

Maintainer's description of the shared-library consumption boundary:
https://github.com/lovell/sharp-libvips/issues/246
https://github.com/lovell/sharp/issues/3565
