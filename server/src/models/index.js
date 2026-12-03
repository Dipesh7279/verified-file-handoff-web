const { Schema } = require('mongoose');

async function initializeModels(connection) {
  const userSchema = new Schema({
    email: { type: String, required: true, unique: true },
    passwordHash: { type: String, required: true, select: false },
  });

  const sessionSchema = new Schema({
    tokenHash: { type: String, required: true, unique: true },
    user: { type: Schema.Types.ObjectId, required: true, ref: 'User' },
    expiresAt: { type: Date, required: true, index: { expires: 0 } },
  });

  const fileSchema = new Schema({
    owner: { type: Schema.Types.ObjectId, required: true },
    storageKey: { type: String, required: true, unique: true },
    name: { type: String, required: true },
    size: { type: Number, required: true },
    deleting: { type: Boolean, default: false },
    uploadState: { type: String, enum: ['pending', 'discarding'] },
    uploadCopy: { type: Boolean },
    uploadOperationId: { type: String, immutable: true },
  }, { timestamps: true });
  fileSchema.index({ owner: 1, createdAt: -1 });
  fileSchema.index({ owner: 1, uploadOperationId: 1 }, {
    unique: true, partialFilterExpression: { uploadOperationId: { $type: 'string' } },
  });

  const manifestEntry = new Schema({
    fileId: { type: Schema.Types.ObjectId, required: true },
    name: { type: String, required: true },
    size: { type: Number, required: true },
    checksum: { type: String, required: true },
    verificationHash: { type: String, required: true },
  }, { _id: false });
  const receipt = new Schema({
    recipientName: { type: String, required: true },
    confirmedAt: { type: Date, required: true },
  }, { _id: false });
  const receiptRevision = new Schema({
    revision: { type: Number, required: true },
    manifest: { type: [manifestEntry], required: true },
    receipt: { type: receipt, required: true },
  }, { _id: false });
  const replacement = new Schema({
    fileId: { type: Schema.Types.ObjectId, required: true },
    reason: { type: String, required: true, maxlength: 200 },
  });
  const handoffSchema = new Schema({
    owner: { type: Schema.Types.ObjectId, required() { return !this.demo; }, immutable: true },
    demo: { type: Boolean, default: false, immutable: true },
    purgeAt: { type: Date, index: { expires: 0 }, immutable: true },
    tokenHash: { type: String, required: true, unique: true, immutable: true },
    challenge: { type: String, required: true, immutable: true },
    creationHash: { type: String, unique: true, sparse: true, immutable: true },
    manifest: { type: [manifestEntry], required: true },
    revision: { type: Number, default: 1 },
    replacement: { type: replacement, default: null },
    receiptHistory: { type: [receiptRevision], default: undefined },
    expiresAt: { type: Date, required: true, immutable: true },
    revokedAt: { type: Date, default: null },
    verifiedFileIds: [Schema.Types.ObjectId],
    receipt: { type: receipt, default: null },
  }, { timestamps: true });
  handoffSchema.index({ owner: 1, createdAt: -1, _id: -1 });
  fileSchema.index({ uploadState: 1 }, { sparse: true });
  fileSchema.index({ uploadCopy: 1 }, { sparse: true });
  fileSchema.index({ deleting: 1, _id: 1 }, { partialFilterExpression: { deleting: true } });

  const User = connection.model('User', userSchema);
  const Session = connection.model('Session', sessionSchema);
  const File = connection.model('File', fileSchema);
  const Handoff = connection.model('Handoff', handoffSchema);
  await Promise.all([User.init(), Session.init(), File.init(), Handoff.init()]);
  return { User, Session, File, Handoff };
}

module.exports = { initializeModels };
