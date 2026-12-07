/*
 * Copyright (c) 2026 Tom Rodriguez ("Toasty") — <toasty@heroiclands.org>
 * SPDX-License-Identifier: GPL-3.0-or-later
 */
// The public site is built by the npm script the deploy workflow names. These
// checks run that script through npm with `run-s` and `package-build` replaced
// by recorders, so they prove what npm forwards to the site build without
// building the site, then derive the build's origins from the forwarded argv.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { siteBuildConfig } from "@heroiclands/package-build/content-config";
import { loadPackConfig } from "@heroiclands/package-build/engine/pack-config";

const yaml = createRequire(import.meta.resolve("@heroiclands/package-build/package.json"))("yaml");
const PUBLIC_ROOT = "heroiclands.org";
const SHARED_DEPLOY = /\/\.gitea\/workflows\/deploy-package-site\.yml@/;

/**
 * The npm script the deploy workflow builds the public site with: the shared
 * workflow's `build-script` input, which defaults to `build:site`.
 *
 * @returns {string} The script name.
 */
function deployedScript() {
    const workflow = yaml.parse(fs.readFileSync(".gitea/workflows/deploy-site.yml", "utf8"));
    const jobs = Object.values(workflow.jobs).filter((job) => SHARED_DEPLOY.test(job.uses ?? ""));
    assert.equal(jobs.length, 1, "deploy-site.yml must call the shared site deployment once");
    return jobs[0].with?.["build-script"] ?? "build:site";
}

/**
 * Run an npm script with `run-s` and `package-build` recorded instead of run.
 *
 * @param {string} script - The npm script.
 * @param {string[]} [args] - Arguments passed after `--`.
 * @returns {string[][]} Each recorded command line, the command name first.
 */
function recordScript(script, args = []) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "site-build-argv-"));
    try {
        const log = path.join(dir, "argv");
        const shell = path.join(dir, "record-shell");
        // npm runs a script as `<script-shell> -c <command>`. Shell functions
        // take precedence over node_modules/.bin on PATH.
        fs.writeFileSync(
            shell,
            [
                "#!/usr/bin/env bash",
                "set -e",
                `record() { local IFS=$'\\x1f'; printf '%s\\n' "$*" >> "$SITE_BUILD_ARGV"; }`,
                'run-s() { record run-s "$@"; }',
                'package-build() { record package-build "$@"; }',
                'while [ "$#" -gt 0 ] && [ "$1" != "-c" ]; do shift; done',
                'eval "$2"',
                "",
            ].join("\n"),
            { mode: 0o755 },
        );
        const result = spawnSync(
            "npm",
            [
                "run",
                "--silent",
                `--script-shell=${shell}`,
                script,
                ...(args.length ? ["--", ...args] : []),
            ],
            { encoding: "utf8", env: { ...process.env, SITE_BUILD_ARGV: log } },
        );
        assert.equal(result.status, 0, result.stderr);
        return fs
            .readFileSync(log, "utf8")
            .trimEnd()
            .split("\n")
            .map((line) => line.split("\x1f"));
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
}

/**
 * The value of a `--name value` or `--name=value` option in an argv.
 *
 * @param {string[]} argv - The arguments.
 * @param {string} name - The option name, without dashes.
 * @returns {string | undefined} The value, or undefined when absent.
 */
function option(argv, name) {
    const flag = `--${name}`;
    for (let i = 0; i < argv.length; i++) {
        if (argv[i] === flag) return argv[i + 1];
        if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1);
    }
    return undefined;
}

/**
 * The `package-build site build` call a recorded script made.
 *
 * @param {string[][]} calls - The recorded command lines.
 * @returns {string[]} The arguments after `site build`.
 */
function siteBuildArgs(calls) {
    const builds = calls.filter(
        ([command, group, action]) =>
            command === "package-build" && group === "site" && action === "build",
    );
    assert.equal(builds.length, 1, `expected one site build, got ${JSON.stringify(calls)}`);
    return builds[0].slice(3);
}

test("the deployed site script selects the public root for package-build site build", () => {
    const calls = recordScript(deployedScript());
    assert.deepEqual(calls[0], ["run-s", "build:deps"], "dependencies are fetched first");
    assert.deepEqual(siteBuildArgs(calls), ["--root", PUBLIC_ROOT]);
});

test("arguments given to the deployed site script reach package-build site build", () => {
    const calls = recordScript(deployedScript(), ["--out", "build/site-fixture"]);
    assert.deepEqual(calls[0], ["run-s", "build:deps"], "forwarded arguments stay off run-s");
    assert.deepEqual(siteBuildArgs(calls), ["--root", PUBLIC_ROOT, "--out", "build/site-fixture"]);
});

test("the forwarded argv gives the build www and CDN origins on the public root", () => {
    const argv = siteBuildArgs(recordScript(deployedScript()));
    const authored = loadPackConfig();
    const config = siteBuildConfig(authored, {
        root: option(argv, "root"),
        baseUrl: option(argv, "base-url"),
        assets: option(argv, "assets"),
    });
    const homepage = new URL(config.homepage);
    assert.equal(homepage.origin, `https://www.${PUBLIC_ROOT}`);
    assert.equal(homepage.pathname, new URL(authored.homepage).pathname, "package prefix kept");
    assert.equal(config.site.assets, `https://cdn.${PUBLIC_ROOT}`);
});
