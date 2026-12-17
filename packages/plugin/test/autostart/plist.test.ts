import { describe, expect, test } from 'vitest';
import { buildPlist, jobPath, LABEL, plistPath, START_INTERVAL_SECONDS } from '../../server/autostart/plist';

const options = { node: '/opt/homebrew/bin/node', bundle: '/Users/me/agent-teams/packages/plugin/dist/agent-teams.mjs', path: '/opt/homebrew/bin:/usr/bin:/bin', home: '/Users/me', logsDir: '/Users/me/.agent-teams/logs' };

describe('the launchd plist', () => {
  test('runs `autostart run` of the bundle once at load, with a PATH that finds paseo and opencode', () => {
    const plist = buildPlist(options);
    expect(plist).toContain(`<key>Label</key>\n  <string>${LABEL}</string>`);
    expect(plist).toMatch(/<key>RunAtLoad<\/key>\s*<true\/>/);
    expect(plist).toMatch(/<array>\s*<string>\/opt\/homebrew\/bin\/node<\/string>\s*<string>\/Users\/me\/agent-teams\/packages\/plugin\/dist\/agent-teams\.mjs<\/string>\s*<string>autostart<\/string>\s*<string>run<\/string>\s*<\/array>/);
    expect(plist).toMatch(/<key>PATH<\/key>\s*<string>\/opt\/homebrew\/bin:\/usr\/bin:\/bin<\/string>/);
    expect(plist).toMatch(/<key>HOME<\/key>\s*<string>\/Users\/me<\/string>/);
    expect(plist).toContain('/Users/me/.agent-teams/logs/autostart.launchd.log');
  });

  test('also runs every 2 minutes (StartInterval), which is what makes the job a watchdog', () => {
    expect(START_INTERVAL_SECONDS).toBe(120);
    expect(buildPlist(options)).toMatch(/<key>StartInterval<\/key>\s*<integer>120<\/integer>/);
  });

  test('has no KeepAlive (Paseo\'s own supervisor restarts the worker) and keeps the supervisor alive when the job exits', () => {
    const plist = buildPlist(options);
    expect(plist).not.toContain('KeepAlive');
    expect(plist).toMatch(/<key>AbandonProcessGroup<\/key>\s*<true\/>/);
  });

  test('escapes what XML needs escaped, and carries no secret', () => {
    const plist = buildPlist({ ...options, bundle: '/Users/a&b/<x>/agent-teams.mjs' });
    expect(plist).toContain('/Users/a&amp;b/&lt;x&gt;/agent-teams.mjs');
    expect(plist).not.toMatch(/PASSWORD|TOKEN/i);
  });

  test('the job PATH is the programs\' folders, then the system\'s, without repeats', () => {
    expect(jobPath(['/opt/homebrew/bin/node', '/opt/homebrew/bin/paseo', '/Users/me/.opencode/bin/opencode', undefined, 'paseo'])).toBe('/opt/homebrew/bin:/Users/me/.opencode/bin:/usr/bin:/bin:/usr/sbin:/sbin');
  });

  test('the plist is named after the label, in the LaunchAgents folder', () => {
    expect(plistPath('/h/Library/LaunchAgents')).toBe(`/h/Library/LaunchAgents/${LABEL}.plist`);
    expect(LABEL).toMatch(/^[a-z0-9.]+\.agent-teams\.paseo$/);
  });
});
