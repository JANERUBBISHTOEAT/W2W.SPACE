![W2W.SPACE](https://socialify.git.ci/JANERUBBISHTOEAT/W2W.SPACE/image?font=Raleway&language=1&logo=https%3A%2F%2Fw2w.space%2Fsvg%2Fw2w_flat.svg&name=1&pattern=Diagonal+Stripes&theme=Auto)

# 🌐 WebToWeb (W2W)

[![Deploy W2W](https://github.com/JANERUBBISHTOEAT/W2W.SPACE/actions/workflows/deploy.yml/badge.svg?branch=main&event=push)](https://github.com/JANERUBBISHTOEAT/W2W.SPACE/actions/workflows/deploy.yml?query=branch%3Amain+event%3Apush)

> A browser-based P2P file sharing application built with Remix and WebTorrent

![Dashboard](img/dashboard.png)

**WebToWeb** transfers files directly between browsers without signing in. The service stores public file metadata and shared text. Anyone with a working link or short code can open that share.

🔗 **Live Demo**: [w2w.space](https://w2w.space/)

---

## ✨ Features

- 🚀 **Fast P2P Transfer**: Direct peer-to-peer file sharing using WebTorrent protocol
- 🔒 **Account-free sharing** works without sending file bytes to the W2W server
- 💾 **Large File Support**: Downloads are assembled in chunks within the browser’s storage and memory limits
- 🔑 **Token-Based Access**: Simple 1–6 digit code for finding a shared file or text
- 🎨 **Modern UI**: Clean and intuitive user interface built with Remix
- ⚡ **Real-Time Progress**: Live transfer progress with peer information
- 🌍 **Browser-Based**: Works in all modern browsers (Chrome, Firefox, Safari, Edge)

Drag the desktop sidebar's right edge to resize it, or drag it left to collapse
the list into file-type icons. Hover or focus an icon to read its name. The
sidebar width is remembered in this browser; the text editor adapts to the
remaining space. On phones, a compact toolbar opens the history drawer or search,
leaving the full screen width available for files and text editing.
Transfer bands and the status indicator remain visible while seeding or
downloading in portrait and landscape layouts.

---

## 🎯 Use Cases

Use a trusted device for sensitive material. On shared computers, consider a private browser window for temporary transfers.

- **University Labs**: Share files without logging into cloud services
- **Library Computers**: Transfer public material without signing in
- **Classroom Presentations**: Quick file sharing during presentations
- **Temporary File Exchange**: Share a file while both peers are online

### Before leaving a shared computer

Close every W2W tab to stop sharing. Remove any downloaded files you no longer
need, then clear site data for `w2w.space` in that browser profile if you are
finished with **all** of its local records. Clearing site data also removes local
notes, saved text, recovery copies and cached file pieces. It can erase the only
copy of an expired share. On a shared profile, check with its owner first.

A public share can outlive a local deletion. Other people may still have a copy
of the file or a working link. Never put confidential text in a public share.

<!-- Stable target for the application's footer on GitHub Pages and GitHub. -->
<a id="why-w2w"></a>

### Why WebToWeb over alternatives?

✅ **No Login Required** - Keep your accounts safe  
✅ **Direct transfers** - File bytes stay on peers, including browser storage\
✅ **No upload step** - The sender prepares the file locally\
✅ **Large transfers** - File bytes travel directly between peers\
✅ **No Speed Limits** - Full bandwidth utilization  
✅ **Short Tokens** - Simple 1–6 digit codes instead of long URLs

---

## 📸 Screenshots

<!-- Jekyll needs markdown="1" to render Markdown inside HTML disclosure blocks. -->
<details markdown="1">
<summary>📊 Dashboard</summary>

The dashboard shows this browser’s personal file records. Names, notes and favorites stay in this browser; removing a record does not remove a shared resource.

![Dashboard](img/dashboard.png)

</details>

<details markdown="1">
<summary>🔄 Two-Way Sharing</summary>

File or text can be shared with a single click, providing seamless peer-to-peer transfer.

![New](img/new.png)

</details>

<details markdown="1">
<summary>📄 File Sharing</summary>

#### New File

Create a local file draft, then select a file to seed. Its sharing token appears only after the magnet is ready.

![New File](img/file-new.png)

#### Seed File

Seed the file to the P2P network

![Edit File](img/file-edit.png)

..and get a token

![Save File](img/file-seeded.png)

#### Download File

Get files by entering the token code.

![Retrieve File](img/file-downloading.png)

<!-- TODO: add download screenshot -->
<!-- ..and downloaded -->

</details>

<details markdown="1">
<summary>📝 Text Sharing</summary>

#### New Text

Create and share text snippets instantly.

![New Text](img/text-new.png)

#### Edit Text

Full-featured VS Code's editor ([Monaco Editor](https://github.com/microsoft/monaco-editor)) embedded in browser.

![Edit Text](img/text-editor.png)

#### Save Text

Anyone holding the text link can save its shared content; the document keeps the same ID.

![Save Text](img/text-save.png)

#### Retrieve Text

Retrieve text by entering the token code.

![Retrieve Text](img/text-redir.png)

</details>

---

See the [anonymous Share model](docs/SHARES.md) for identity, expiry, private file records and the intentional reset of legacy share links. Screenshots below document the existing visual design; labels reflecting ownership and personal text metadata have changed.

## 🚀 Quick Start

### Local development and validation

Use Node.js **24.22.1**, npm **11.19.1**, and Redis. The maintained application is in `remix/`; the obsolete `POC/` implementation has been removed.

Follow the [development guide](remix/README.md) for a frozen dependency installation, explicit Redis ports, startup, and regression tests. The development server uses port **5173**. Production requires a securely configured session secret.

See [compatibility findings](docs/COMPATIBILITY.md) for tested versions and remaining upstream advisories, and [release/rollback instructions](docs/RELEASE.md) before publishing. Release tooling validates the exact commit and replaces only the application service.

GitHub Actions automatically runs that release pipeline on pushes to `main` and
supports manual runs from the Actions tab. Set the SSH address with the
`DEPLOY_SERVER` environment variable (for example, `user@w2w.space`); no server IP
is embedded in the deployment script. See the [Actions configuration](docs/RELEASE.md#github-actions-automation)
for the required repository variables, registry credentials and trusted SSH key.

---

## 🛠️ Tech Stack

- **Framework**: [Remix](https://remix.run/) - Full-stack web framework
- **P2P Engine**: [WebTorrent](https://github.com/webtorrent/webtorrent) - Peer-to-peer file sharing
- **Editor**: Monaco Editor - VS Code's editor embedded in browser
- **Database**: Redis - Fast, in-memory data store
- **Styling**: CSS3 with custom design
- **Icons**: Font Awesome

---

## 📁 Project Structure

```
CSCC09-24F-Project/
├── remix/                    # Main application
│   ├── app/
│   │   ├── routes/          # Remix routes
│   │   └── utils/           # Server utilities
│   ├── public/              # Static assets
│   └── dockerfile           # Container configuration
├── deploy.sh                # Automated deployment script
└── img/                     # Screenshots and assets
```

---

## 📝 Available Scripts

- `npm run dev` - Start development server
- `npm run build` - Build for production
- `npm run start` - Start production server
- `./deploy-auto.sh` - Explicit verify/build/publish/release/rollback actions (see the release guide)

---

## ⚠️ Limitations

- **WebRTC Required**: Works in modern browsers (Chrome, Firefox, Safari, Edge, Opera)
- **Both Devices Online**: Requires both sender and receiver to be online simultaneously
- **Network Restrictions**: May not work on heavily firewalled networks (corporate, university networks)
- **Public Protocol**: Files are shared via public magnet links; short tokens are convenience codes, not authentication
- **Expiry** applies to public metadata and text after 30 idle days. It leaves local files and browser backups in place.
- **Browser storage** can include history, notes, cached pieces and complete recovery copies of files and saved texts. Downloads are separate.

---

## 🤝 Contributing

Contributions are welcome! Please feel free to submit a Pull Request.

---

## 📄 License

This project is licensed under the MIT License.

---

## 🙏 Acknowledgments

This project was developed as part of the **CSCC09** course project at the **University of Toronto Scarborough (UTSC)**, under the supervision of **Prof. Thierry Sans**.

- Course: [CSCC09 - Web Development](https://thierrysans.me/CSCC09/)
- Institution: [UTSC](https://www.utsc.utoronto.ca/cms/)
- Professor: [Prof. Thierry Sans](https://thierrysans.me/)

---

<div align="center">
Made with ❤️ by the CSCC09 Team
</div>
