# Publishing checklist

These steps need the maintainer's own accounts, so they are not automated.

1. **Publisher ID.** Create a publisher at <https://marketplace.visualstudio.com/manage> (Azure DevOps
   sign-in) and replace `"publisher": "local"` in `package.json` with it.
2. **Repository.** Push the code to a public repository, add `"repository": {"type": "git", "url": ...}`
   and `"bugs"` to `package.json`, and drop `--allow-missing-repository` from the `package` script.
3. **Icon.** Add a 128×128 PNG (e.g. `media/icon.png`) and `"icon": "media/icon.png"` to `package.json`.
4. **Licence.** `LICENSE` is MIT with a blank copyright holder: fill in your name or institution.
5. **Changelog.** Add `CHANGELOG.md` (the Marketplace shows it).
6. **Package and test.** Run `npm test`, then `npm run package`. Install the `.vsix` in a *clean* VS Code
   profile (`code --profile Test --install-extension leanify-latex-x.y.z.vsix`) and try each provider you
   advertise with a real key.
7. **Publish** to both marketplaces, so that VSCodium, Cursor and similar editors can install it too:
   - VS Code Marketplace: `npx vsce login <publisher>`, then `npx vsce publish`
   - Open VSX: create a token at <https://open-vsx.org>, then `npx ovsx publish leanify-latex-x.y.z.vsix -p <token>`
8. **Privacy statement.** The Marketplace page should say what is sent to model providers. The
   README's "What is sent to the provider" section can serve as this.
