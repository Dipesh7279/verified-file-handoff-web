const express = require('express');
const { rateLimit } = require('express-rate-limit');
const { createHash, randomBytes, scrypt, timingSafeEqual } = require('node:crypto');
const { promisify } = require('node:util');
const { HttpError } = require('../utils/http-error');

const deriveKey = promisify(scrypt);
const cookieName = 'file_server_session';
const sessionDuration = 7 * 24 * 60 * 60 * 1000;
const scryptOptions = { N: 2 ** 15, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const dummyHash = `${'0'.repeat(32)}:${'0'.repeat(128)}`;
const passwordHashPattern = /^[0-9a-f]{32}:[0-9a-f]{128}$/;

function hashToken(token) {
  return createHash('sha256').update(token).digest('hex');
}

function sessionToken(req) {
  const prefix = `${cookieName}=`;
  const cookie = req.headers.cookie?.split(';').map(value => value.trim())
    .find(value => value.startsWith(prefix));
  const token = cookie?.slice(prefix.length);
  return /^[A-Za-z0-9_-]{43}$/.test(token ?? '') ? token : null;
}

function credentials(body = {}) {
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = body?.password;
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
    throw new HttpError(400, 'Enter a valid email address.');
  }
  if (typeof password !== 'string' || password.length < 12 || password.length > 128) {
    throw new HttpError(400, 'Use a password between 12 and 128 characters.');
  }
  return { email, password };
}

function createAuth({ User, Session }, { production, allowRegistration }, before = []) {
  const router = express.Router();
  const cookieOptions = { httpOnly: true, secure: production, sameSite: 'strict', path: '/' };
  const authLimit = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: 40,
    standardHeaders: 'draft-8',
    legacyHeaders: false,
    message: { success: false, error: 'Too Many Requests', message: 'Try again in a few minutes.' },
  });

  async function requireUser(req, res, next) {
    const token = sessionToken(req);
    const session = token ? await Session.findOne({
      tokenHash: hashToken(token),
      expiresAt: { $gt: new Date() },
    }).lean() : null;
    const user = session ? await User.findById(session.user).select('email').lean() : null;
    if (!user) throw new HttpError(401, 'Sign in to continue.');
    req.user = user;
    next();
  }

  router.post('/register', before, authLimit, async (req, res) => {
    if (!allowRegistration) throw new HttpError(403, 'Account creation is closed. You can still try a sample handoff.');
    const { email, password } = credentials(req.body);
    const salt = randomBytes(16).toString('hex');
    const hash = await deriveKey(password, salt, 64, scryptOptions);
    try {
      await User.create({ email, passwordHash: `${salt}:${hash.toString('hex')}` });
    } catch (error) {
      if (error.code === 11000) throw new HttpError(409, 'An account with this email already exists.');
      throw error;
    }
    res.status(201).json({ email });
  });

  router.post('/login', before, authLimit, async (req, res) => {
    const { email, password } = credentials(req.body);
    const user = await User.findOne({ email }).select('+passwordHash');
    const validHash = typeof user?.passwordHash === 'string'
      && user.passwordHash.length === dummyHash.length && passwordHashPattern.test(user.passwordHash);
    if (user && !validHash) console.warn('Sign-in found an invalid stored password hash.');
    const [salt, expectedHash] = (validHash ? user.passwordHash : dummyHash).split(':');
    const actualHash = await deriveKey(password, salt, 64, scryptOptions);
    if (!timingSafeEqual(actualHash, Buffer.from(expectedHash, 'hex')) || !validHash) {
      throw new HttpError(401, 'Email or password is incorrect.');
    }

    const previousToken = sessionToken(req);
    const token = randomBytes(32).toString('base64url');
    const session = {
      tokenHash: hashToken(token),
      user: user._id,
      expiresAt: new Date(Date.now() + sessionDuration),
    };
    if (previousToken) {
      // Replace the old token and persist the new one in a single database write.
      await Session.updateOne({ tokenHash: hashToken(previousToken) }, { $set: session }, {
        upsert: true, runValidators: true,
      });
    } else {
      await Session.create(session);
    }
    res.cookie(cookieName, token, { ...cookieOptions, maxAge: sessionDuration });
    res.json({ email: user.email });
  });

  router.get('/me', before, requireUser, (req, res) => {
    res.json({ email: req.user.email });
  });

  router.post('/logout', before, async (req, res) => {
    const token = sessionToken(req);
    if (token) await Session.deleteOne({ tokenHash: hashToken(token) });
    res.clearCookie(cookieName, cookieOptions);
    res.sendStatus(204);
  });

  return { router, requireUser };
}

module.exports = { createAuth };
