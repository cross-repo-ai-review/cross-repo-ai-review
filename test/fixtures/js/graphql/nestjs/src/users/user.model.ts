import { Field, ID, Int, InterfaceType, ObjectType, registerEnumType } from '@nestjs/graphql';

export enum Role {
  ADMIN = 'ADMIN',
  MEMBER = 'MEMBER',
}
registerEnumType(Role, { name: 'Role' });

@InterfaceType()
export abstract class Node {
  @Field(() => ID)
  id: string;
}

@ObjectType({ implements: () => [Node] })
export class User extends Node {
  @Field()
  email: string;

  @Field({ nullable: true })
  displayName?: string;

  @Field(() => Int)
  age: number;

  @Field(() => Role)
  role: Role;

  @Field(() => [String], { nullable: 'items' })
  tags: string[];

  // Not a GraphQL field: no decorator.
  passwordHash: string;
}

@ObjectType('Post')
export class PostModel {
  @Field(() => ID)
  id: string;

  @Field()
  title: string;
}
