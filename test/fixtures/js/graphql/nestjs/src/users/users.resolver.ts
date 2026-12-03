import { Args, ID, Mutation, Parent, Query, ResolveField, Resolver } from '@nestjs/graphql';
import { CreateUserInput, PageArgs } from './inputs';
import { PostModel, User } from './user.model';

@Resolver(() => User)
export class UsersResolver {
  @Query(() => User, { nullable: true })
  user(@Args('id', { type: () => ID }) id: string): Promise<User | null> {
    return this.users.find(id);
  }

  @Query(() => [User], { name: 'users' })
  list(@Args() page: PageArgs) {
    return this.users.list(page);
  }

  @Mutation(() => User)
  createUser(@Args('input') input: CreateUserInput): Promise<User> {
    return this.users.create(input);
  }

  @ResolveField(() => [PostModel])
  posts(@Parent() user: User, @Args('first', { type: () => Int, nullable: true }) first?: number) {
    return this.posts.byAuthor(user.id, first);
  }
}
