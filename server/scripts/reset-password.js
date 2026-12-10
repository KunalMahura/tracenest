#!/usr/bin/env node
'use strict';

/**
 * Local admin helper: list accounts, or set a new password for one.
 * Passwords are stored as bcrypt hashes, so a forgotten one can't be read
 * back, only replaced. Run it where the database is (dev / your own server):
 *
 *   docker compose exec api node scripts/reset-password.js
 *       → lists every account (email, name, projects)
 *   docker compose exec api node scripts/reset-password.js you@example.com 'NewPassword123'
 *       → sets a new password (min 8 characters)
 */

require('dotenv').config();
const path = require('path');
const mongoose = require('mongoose');

const SRC = path.join(__dirname, '../src');
const env = require(path.join(SRC, 'config/env'));
const User = require(path.join(SRC, 'models/User'));
const Project = require(path.join(SRC, 'models/Project'));

async function main() {
  const [email, newPassword] = process.argv.slice(2);
  await mongoose.connect(env.MONGO_URI, { serverSelectionTimeoutMS: 15000 });

  if (!email) {
    const users = await User.find().select('email name createdAt').sort({ createdAt: 1 }).lean();
    if (!users.length) console.log('No accounts yet. Register at http://localhost:5173');
    for (const u of users) {
      const projects = await Project.find({ userId: u._id }).select('name').lean();
      console.log(`${u.email}  (${u.name})  projects: ${projects.map((p) => p.name).join(', ') || 'none'}`);
    }
  } else {
    if (!newPassword || newPassword.length < 8) throw new Error('Give a new password of at least 8 characters');
    const user = await User.findOne({ email: email.toLowerCase().trim() });
    if (!user) throw new Error(`No account with email ${email}`);
    user.passwordHash = newPassword; // hashed by the User model's pre-save hook (bcrypt)
    await user.save();
    console.log(`Password updated for ${user.email}. Log in at http://localhost:5173`);
  }
  await mongoose.disconnect();
}

main().catch(async (err) => {
  console.error(err.message);
  await mongoose.disconnect().catch(() => {});
  process.exit(1);
});
