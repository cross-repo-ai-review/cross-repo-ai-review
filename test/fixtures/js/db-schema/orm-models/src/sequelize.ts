import { DataTypes, Model, Sequelize } from 'sequelize';
const sequelize = new Sequelize('sqlite::memory:');

export const Invoice = sequelize.define('Invoice', {
  number: { type: DataTypes.STRING(20), allowNull: false, unique: true },
  total: { type: DataTypes.DECIMAL, defaultValue: 0 },
  orgId: { type: DataTypes.INTEGER, field: 'org_id', references: { model: 'organisations', key: 'id' } },
}, { tableName: 'invoices' });

class Category extends Model {}
Category.init({ label: DataTypes.TEXT }, { sequelize, timestamps: false });
