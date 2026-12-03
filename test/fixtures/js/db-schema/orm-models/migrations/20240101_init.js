exports.up = function (knex) {
  return knex.schema
    .createTable('widgets', (t) => {
      t.increments('id');
      t.string('sku', 40).notNullable().unique();
      t.integer('owner_id').references('id').inTable('teams');
      t.timestamps();
    })
    .createTable('scratch', (t) => {
      t.text('x');
    });
};
exports.down = function (knex) {
  return knex.schema.dropTable('widgets');
};
