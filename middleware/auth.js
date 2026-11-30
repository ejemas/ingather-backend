const jwt = require('jsonwebtoken');
const { isTokenStillValid } = require('../utils/sessionGuard');
const { verifyCityPass, recordCityPassChanges } = require('../utils/cities');

const auth = async (req, res, next) => {
  let decoded;
  try {
    // Get token from header
    const token = req.header('Authorization')?.replace('Bearer ', '');

    if (!token) {
      return res.status(401).json({ error: 'No authentication token, access denied' });
    }

    // Verify token
    decoded = jwt.verify(token, process.env.JWT_SECRET);
  } catch (error) {
    return res.status(401).json({ error: 'Token is not valid' });
  }

  // HQ managing one of its cities (Cities, Nov 2026). Only these tokens carry hqChurchId;
  // every other sign-in goes through exactly the same steps as before.
  if (decoded.hqChurchId !== undefined) {
    let refused;
    try {
      refused = await verifyCityPass(decoded, req);
    } catch (error) {
      refused = { status: 403, body: { error: 'This city is no longer part of your HQ.', code: 'CITY_ACCESS_ENDED' } };
    }
    if (refused) return res.status(refused.status).json(refused.body);
    req.churchId = decoded.churchId;
    req.email = decoded.email;
    req.tokenExp = decoded.exp;
    req.hqChurchId = decoded.hqChurchId;
    recordCityPassChanges(req, res, decoded.hqChurchId, decoded.churchId);
    return next();
  }

  // Signed in before the password was last changed: this device has been signed out.
  if (!(await isTokenStillValid(decoded))) {
    return res.status(401).json({ error: 'Your password was changed, so you were signed out. Please log in again.', code: 'SESSION_ENDED' });
  }

  req.churchId = decoded.churchId;
  req.email = decoded.email;
  req.tokenExp = decoded.exp;
  return next();
};

module.exports = auth;
