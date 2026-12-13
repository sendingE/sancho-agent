# Signed macOS previews

The **Build signed macOS preview** workflow packages the current public `main` commit for Apple Silicon with macOS 15 or newer. It verifies the Ubuntu and Apple Silicon Source checks for that exact commit before signing. After the maintainer approves the `release` environment, the workflow validates the signed app, disk image and notarization tickets.

## Set up the release environment

Create a GitHub environment named `release`. Allow deployments from the `main` branch and require a release maintainer's approval. Keep the Apple values in **Environment secrets**. Only the signing step needs the private keys and credentials.

| Environment secret | Value |
| --- | --- |
| `CSC_LINK` | Base64 of the password-protected Developer ID Application `.p12` export. Include the certificate and its private key. |
| `CSC_KEY_PASSWORD` | The password set when exporting the `.p12`. |
| `APPLE_API_KEY_P8` | The contents of the App Store Connect Team API key `.p8` file. |
| `APPLE_API_KEY_ID` | Key ID of that Team API key. |
| `APPLE_API_ISSUER` | Issuer ID on the App Store Connect Team Keys page. |
| `APPLE_TEAM_ID` | Team ID on the Apple Developer account membership page. |

Export the identity using [Apple's signing identity guide](https://developer.apple.com/documentation/xcode/sharing-your-teams-signing-certificates). The `.p8` is available once from [App Store Connect Team Keys](https://appstoreconnect.apple.com/access/integrations/api). [Apple's notarization guide](https://developer.apple.com/documentation/technotes/tn3147-migrating-to-the-latest-notarization-tool) explains the identifiers used by `notarytool`.

## Request and verify a preview

Generate a temporary recipient certificate and private key on the Mac that will receive the package.

```sh
umask 077
openssl req -x509 -newkey rsa:3072 -nodes -sha256 -days 3 \
  -subj '/CN=Sancho Preview Encryption' \
  -keyout preview-key.pem -out preview-recipient.pem
base64 -i preview-recipient.pem | pbcopy
```

Run the workflow from `main` with that public certificate as `recipient_certificate`. Keep `preview-key.pem` on the receiving Mac. After the approval and checks pass, download the `sancho-macos-preview-<run>-<attempt>` workflow artifact.

```sh
openssl cms -decrypt -binary -inform DER -in sancho-preview.cms \
  -recip preview-recipient.pem -inkey preview-key.pem -out sancho-preview.zip
ditto -x -k sancho-preview.zip extracted-preview
(cd extracted-preview && shasum -a 256 -c SHA256SUMS.txt)
```

The encrypted Actions artifact contains the DMG, a commit and run receipt, and SHA-256 checksums. The workflow runs with read-only repository permissions and creates no tag or GitHub Release. Install the DMG app once the checksum, expected commit and macOS Gatekeeper assessment match.
