import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
    checkAuditPolicy,
    checkProductionAudit,
    validateAudit,
} from './check-audit-policy.mjs';

const root = path.resolve(import.meta.dirname, '..');

function hashLockfile(directory) {
    return createHash('sha256')
        .update(readFileSync(path.join(directory, 'package-lock.json')))
        .digest('hex');
}

function queryNpm(directory, flags) {
    const result = spawnSync(
        'npm',
        [
            '--prefix',
            directory,
            'audit',
            '--package-lock-only',
            '--ignore-scripts',
            '--json',
            ...flags,
        ],
        { cwd: directory, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 },
    );
    if (result.error) throw result.error;
    // npm returns 1 for a successful query containing findings. Its JSON
    // distinguishes findings from registry failures.
    if (result.status !== 0 && result.status !== 1)
        throw new Error(
            `npm audit exited with ${result.signal ?? result.status}`,
        );
    return JSON.parse(result.stdout);
}

export function auditLockfile(directory, flags, label, query = queryNpm) {
    const lockfileSha256 = hashLockfile(directory);
    const report = query(directory, flags);
    if (lockfileSha256 !== hashLockfile(directory))
        throw new Error(`${label} lockfile changed during audit`);
    const counts = validateAudit(report, label);
    console.log(
        `${label}: lockfile SHA-256 ${lockfileSha256}, ${counts.moderate ?? 0} moderate, ${counts.high} high, ${counts.critical} critical`,
    );
    return {
        label,
        lockfileSha256,
        checkedAt: new Date().toISOString(),
        report,
    };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
    try {
        const [apiDirectory, evidencePath] = process.argv.slice(2);
        if (!apiDirectory || !evidencePath)
            throw new Error(
                'Usage: audit-lockfiles.mjs PRUNED_API_DIRECTORY EVIDENCE_JSON',
            );
        const full = auditLockfile(root, ['--include=dev'], 'Workspace full');
        const production = auditLockfile(
            root,
            ['--omit=dev'],
            'Workspace production',
        );
        if (full.lockfileSha256 !== production.lockfileSha256)
            throw new Error('Workspace lockfile changed between audits');
        const api = auditLockfile(
            path.resolve(apiDirectory),
            ['--omit=dev', '--workspaces=false'],
            'Pruned API production',
        );
        writeFileSync(evidencePath, JSON.stringify([full, production, api]), {
            mode: 0o600,
        });
        const exceptions = JSON.parse(
            readFileSync(
                new URL('./audit-exceptions.json', import.meta.url),
                'utf8',
            ),
        );
        checkProductionAudit(api.report, api.label);
        checkAuditPolicy(
            full.report,
            production.report,
            exceptions,
            full.checkedAt.slice(0, 10),
        );
        console.log('All three audit scopes passed policy.');
    } catch (error) {
        console.error(`Audit failed: ${error.message}`);
        process.exitCode = 1;
    }
}
