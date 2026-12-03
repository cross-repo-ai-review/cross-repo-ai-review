export async function up(knex) {
  await knex.schema.alterTable('widgets', (table) => {
    table.boolean('active').notNullable().defaultTo(true);
    table.dropColumn('updated_at');
    table.renameColumn('sku', 'code');
  });
  await knex.schema.dropTable('scratch');
}
export async function down(knex) {
  await knex.schema.dropTable('widgets');
}
