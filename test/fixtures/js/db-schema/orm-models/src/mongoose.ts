import mongoose, { Schema } from 'mongoose';

const accountSchema = new Schema({
  email: { type: String, required: true, unique: true },
  age: Number,
  tags: [String],
  prefs: { theme: String },
});
export const Account = mongoose.model('Account', accountSchema);
export const Log = mongoose.model('Log', new Schema({ line: String }, { collection: 'audit_log' }));
