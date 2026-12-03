import { DataTypes, Model, Sequelize } from 'sequelize';

const sequelize = new Sequelize('sqlite::memory:');

export class Customer extends Model {}
Customer.init(
  {
    fullName: { type: DataTypes.STRING, field: 'full_name' },
    email: DataTypes.STRING,
  },
  { sequelize, tableName: 'customers' },
);

export const Product = sequelize.define('Product', {
  sku: DataTypes.STRING,
  price: DataTypes.INTEGER,
});

export const byEmail = (email: string) =>
  Customer.findAll({ where: { email }, attributes: ['fullName'], order: [['fullName', 'ASC']] });

export const make = () => Customer.create({ fullName: 'A', email: 'a@b' });

export const rename = () => Customer.update({ fullName: 'B' }, { where: { email: 'a@b' } });

export const drop = () => Customer.destroy({ where: { email: 'a@b' } });

export const cheap = () => Product.findOne({ where: { price: 1 } });
