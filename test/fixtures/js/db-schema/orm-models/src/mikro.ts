import { Entity, ManyToOne, PrimaryKey, Property } from '@mikro-orm/core';

@Entity({ tableName: 'authors' })
export class Author {
  @PrimaryKey()
  id!: number;

  @Property({ length: 100 })
  displayName!: string;
}

@Entity()
export class BookEntry {
  @PrimaryKey()
  id!: number;

  @Property({ nullable: true })
  subtitle?: string;

  @ManyToOne(() => Author)
  authorRef!: Author;
}
