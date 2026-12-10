# Distribution and self-hosting rules

Sentinel is free software under the [GNU AGPL-3.0-only](../LICENSE). You can use it in three ways; the rules below explain what each one allows and requires. Where this page and the licence differ, the licence prevails: this page summarises it and adds the project's branding rules.

## 1. Use the hosted instance

The official instance is **[sentinel.haxurus.com](https://sentinel.haxurus.com)**, run by the project maintainer.

- Add it to your server from the website or the bot's profile in Discord.
- The [privacy policy and terms of service](https://sentinel.haxurus.com/en/legal) apply.
- Free and paid plans are described on the [pricing page](https://sentinel.haxurus.com/en/pricing).

## 2. Self-host it for your own servers

You may run your own copy for servers you manage, privately or in your organisation, with or without changes.

- Create **your own Discord application** and bot token: never reuse credentials from another instance.
- Generate your own secrets as described in [DEPLOYMENT.md](DEPLOYMENT.md); never commit them.
- Build your own container images from your fork. The images under `ghcr.io/haxurus/sentinel` are built for the official instance and come with no guarantee.
- Keep the instance updated: security fixes land on `main`.

## 3. Offer your own instance to other people

If people outside your organisation can use your instance (for example, a public bot that anyone can add), the AGPL and these rules apply.

### Source code (AGPL §13)

- Users of your instance must be able to get **the complete source code of the version you run**, including your changes, under the AGPL-3.0. A public fork that matches what you deploy is the simplest way.
- Set `WEB_URL` and `SUPPORT_URL` for the bot, so that its welcome message links to your website and your support server.
- Set `OWNER_DATA_URL` for the API to your own owner data file (same format as `https://haxurus.com/piva.json`), so that the legal pages do not name Haxurus as the data controller; with an empty value they use the values in `packages/shared/src/owner.ts`.
- Point the website's source links to your fork. They are defined in `apps/web/app/_components/seo.ts` (`REPO_URL`), `apps/web/app/_components/SiteChrome.tsx` and `apps/web/app/_components/PublicHome.tsx`.
- Keep `LICENSE` and the existing copyright notices, and mark your modifications (for example in your fork's README or commit history).
- You may charge for your instance; the source obligations stay the same.

### Name and branding

The **Sentinel** name and logo identify the official project and the hosted instance at sentinel.haxurus.com. So that users are never confused about who runs the bot they add:

- give your public instance **its own bot name, avatar and website**;
- do not present it as the official Sentinel, as run by Haxurus, or as endorsed by the project;
- do not use `sentinel.haxurus.com`, the official Discord server or the maintainer's contacts as yours.

An attribution such as *"based on Sentinel (github.com/haxurus/Sentinel)"* is welcome. Self-hosted instances used only for your own servers may keep the name.

### Your responsibilities as operator

- You are the operator of your instance and responsible for the data it processes. Publish **your own privacy policy and terms of service** with your own contact details: do not reuse the official ones.
- Comply with Discord's [Terms of Service](https://discord.com/terms) and [Developer Policy](https://discord.com/developers/docs/policies-and-agreements/developer-policy), including bot verification and the privileged intents review when your bot grows.
- Do not weaken the read-only capability policy or the encryption to collect more data than the features need.
- Report vulnerabilities you find in Sentinel itself privately through [GitHub](https://github.com/haxurus/Sentinel/security/advisories/new), so that every instance can be fixed.

## No warranty

Sentinel is provided without any warranty, as stated in sections 15 and 16 of the licence. The maintainer does not operate, support or answer for third-party instances.
