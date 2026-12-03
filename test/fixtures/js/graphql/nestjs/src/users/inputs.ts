import { ArgsType, Field, InputType, Int } from '@nestjs/graphql';

@InputType()
export class CreateUserInput {
  @Field()
  email: string;

  @Field({ nullable: true })
  displayName?: string;

  @Field(() => Int, { defaultValue: 18 })
  age: number;
}

@ArgsType()
export class PageArgs {
  @Field(() => Int, { defaultValue: 0 })
  skip: number;

  @Field(() => Int)
  take: number;
}
