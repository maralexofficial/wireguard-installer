'use strict';
// agent/user-cli.js - operator commands for user management, invoked
// by `wireguard user ...` (lib/user.sh). Runs as root, works directly on
// <base>/users.db. Users are created ONLY here (and by the agent's
// own API with users:create) — never by self-registration in the
// GUI, and never automatically when a WireGuard peer is created.
//
// Usage:
//   node user-cli.js create <username> --role <role> --email <mail> [--password <pw>] [--display-name <name>]
//   node user-cli.js list
//   node user-cli.js set-role <username> --role <role>
//   node user-cli.js set-email <username> <email>   (a valid e-mail is required; it cannot be cleared)
//   node user-cli.js create-role <role> --permissions <p1,p2,...> [--description <text>]
//   node user-cli.js list-roles
//   node user-cli.js reset-password <username>
//   node user-cli.js delete <username>
//   node user-cli.js ensure-superadmin
//   node user-cli.js 2fa status <username>
//   node user-cli.js 2fa reset <username> --yes
//   (2FA recovery, 0.2.13: status shows whether a user has 2FA
//   enabled and whether the policy requires it; reset disables
//   2FA completely — the recovery when the authenticator device
//   is lost. Reset needs --yes: it removes a security control.)
//
// Configuration is loaded exactly like the agent does (installer.conf
// as data + WG_BASE / WG_INSTALLER_CONF overrides). The password for
// `create` is generated when --password is omitted and printed ONCE.
const { loadConfig } = require('./lib/config');
const users = require('./lib/users');

function usage() {
  console.error('Usage:');
  console.error('  user-cli.js create <username> --role <role> --email <mail> [--password <pw>] [--display-name <name>]');
  console.error('  user-cli.js list');
  console.error('  user-cli.js set-role <username> --role <role>');
  console.error('  user-cli.js set-email <username> <email>');
  console.error('  user-cli.js create-role <role> --permissions <p1,p2,...> [--description <text>]');
  console.error('  user-cli.js list-roles');
  console.error('  user-cli.js reset-password <username>');
  console.error('  user-cli.js delete <username>');
  console.error('  user-cli.js ensure-superadmin');
  console.error('  user-cli.js 2fa status <username>');
  console.error('  user-cli.js 2fa reset <username> --yes');
  process.exit(1);
}

function parseArgs(argv) {
  const out = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const value = argv[i + 1];
      // Boolean flags (currently only --yes, for the destructive
      // `2fa reset`) take no value — `--yes` alone means true.
      // Every other flag still needs a value, as before.
      if (key === 'yes' && (value === undefined || value.startsWith('--'))) {
        out.flags[key] = 'true';
        continue;
      }
      if (value === undefined || value.startsWith('--')) {
        console.error(`Missing value for --${key}`);
        process.exit(1);
      }
      out.flags[key] = value;
      i += 1;
    } else {
      out.positional.push(arg);
    }
  }
  return out;
}

async function main() {
  const [command, ...rest] = process.argv.slice(2);
  if (!command) usage();
  const args = parseArgs(rest);
  let config;
  try {
    config = loadConfig();
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
  // User management needs the users database, which needs sqlite3.
  const { execFileSync } = require('child_process');
  try {
    execFileSync('sqlite3', ['--version'], { stdio: 'ignore' });
  } catch (e) {
    console.error('ERROR: sqlite3 is required for user management (install it, e.g. apt install sqlite3).');
    process.exit(1);
  }

  try {
    if (command === 'create') {
      const username = args.positional[0];
      const role = args.flags.role;
      if (!username || !role || !args.flags.email) usage();
      const result = await users.createUser(config, username, role, args.flags.password || null, {
        email: args.flags.email,
        display_name: args.flags['display-name'] || null,
      });
      console.log(`User created: ${result.username} (role: ${result.role})`);
      if (result.generatedPassword) {
        console.log('Password (shown once - save it now, it cannot be shown again):');
        console.log(result.generatedPassword);
      }
    } else if (command === 'list') {
      const list = await users.listUsers(config);
      if (list.length === 0) {
        console.log('No users.');
      } else {
        console.log('USERNAME                 ROLE         MUST-CHANGE-PW  CREATED              LAST LOGIN           EMAIL');
        for (const u of list) {
          console.log(`${u.username.padEnd(24)} ${u.role.padEnd(12)} ${u.must_change_password ? 'yes' : 'no'}             ${(u.created_at || '').padEnd(20)} ${(u.last_login_at || 'never').padEnd(20)} ${u.email || '-'}`);
        }
      }
    } else if (command === 'set-role') {
      const username = args.positional[0];
      const role = args.flags.role;
      if (!username || !role) usage();
      // The CLI runs as root, not as a user: no self-change guard
      // applies here (there is no actor); the last-superadmin
      // guard in updateUserRole still applies.
      const result = await users.updateUserRole(config, username, role, null);
      console.log(`User role changed: ${result.username} (role: ${result.role})`);
    } else if (command === 'set-email') {
      const username = args.positional[0];
      const email = args.positional[1];
      if (!username || email === undefined) usage();
      const result = await users.updateUserProfile(config, username, { email });
      console.log(`User e-mail changed: ${result.username} (email: ${result.email || 'none'})`);
    } else if (command === 'create-role') {
      const role = args.positional[0];
      const perms = args.flags.permissions ? args.flags.permissions.split(',').map((p) => p.trim()).filter(Boolean) : [];
      if (!role || perms.length === 0) usage();
      const result = await users.createRole(config, role, perms, args.flags.description || '');
      console.log(`Role created: ${result.role} (permissions: ${result.permissions.join(', ')})`);
    } else if (command === 'list-roles') {
      const roles = await users.listRoles(config);
      if (roles.length === 0) {
        console.log('No roles.');
      } else {
        console.log('ROLE           DESCRIPTION');
        for (const r of roles) {
          console.log(`${r.name.padEnd(14)} ${r.description || ''}`);
        }
      }
    } else if (command === 'reset-password') {
      const username = args.positional[0];
      if (!username) usage();
      const result = await users.createResetToken(config, username);
      console.log(`Reset token for ${result.username} (shown once, valid until ${result.expires_at}):`);
      console.log(result.reset_token);
      console.log('Hand this token to the user out of band; it works exactly once.');
      console.log('With SMTP configured, the GUI can also send the reset by e-mail (forgot-password page).');
    } else if (command === 'delete') {
      const username = args.positional[0];
      if (!username) usage();
      const result = await users.deleteUser(config, username);
      console.log(`User deleted: ${result.deleted}`);
    } else if (command === 'ensure-superadmin') {
      const result = await users.ensureSuperadmin(config);
      if (result.created) {
        // Random initial password (0.2.11, Alex 2026-12-10) —
        // generated in ensureSuperadmin, printed here exactly
        // ONCE. It is never logged or stored anywhere else.
        console.log(`Initial superadmin account created (username: superadmin, e-mail: ${result.email}).`);
        console.log('Initial password (shown once — save it now, it cannot be shown again):');
        console.log(result.password);
      } else {
        console.log('Users already exist; no superadmin created.');
      }
    } else if (command === '2fa') {
      // Two-factor authentication recovery (0.2.13). Runs as
      // root, bypasses GUI permissions by design — this is the
      // recovery when the authenticator device is lost.
      const sub = args.positional[0];
      const username = args.positional[1];
      if (sub === 'status') {
        if (!username) usage();
        const user = await users.getUser(config, username);
        if (!user) throw new Error(`User not found: ${username}`);
        const totp = require('./lib/totp');
        const state = await users.getTotpState(config, username);
        console.log(`Two-factor authentication for ${username} (role: ${user.role}):`);
        console.log(`  enabled: ${state.enabled ? 'yes' : 'no'}`);
        if (state.enabled) {
          console.log(`  enabled at: ${state.enabledAt || 'unknown'}`);
          console.log(`  backup codes left: ${state.backupCodesLeft}`);
        }
        console.log(`  required by policy: ${totp.twofaRequiredForUser(config, user) ? 'yes' : 'no'}`);
      } else if (sub === 'reset') {
        if (!username) usage();
        // Disabling 2FA removes a security control — it needs
        // the explicit --yes, never a silent default.
        if (args.flags.yes !== 'true') {
          console.error('Refusing to disable two-factor authentication without --yes.');
          console.error(`Usage: wireguard user 2fa reset ${username} --yes`);
          process.exit(1);
        }
        const state = await users.getTotpState(config, username);
        if (!state.enabled) {
          console.log(`Two-factor authentication is not enabled for ${username}; nothing to reset.`);
        } else {
          await users.clearTotp(config, username);
          console.log(`Two-factor authentication disabled for ${username} (secret and backup codes removed).`);
          console.log('The user logs in with password only now — and must set up 2FA again at the next login when the policy requires it.');
        }
      } else {
        usage();
      }
    } else {
      usage();
    }
  } catch (err) {
    console.error(`ERROR: ${err.message}`);
    process.exit(1);
  }
}

main();
