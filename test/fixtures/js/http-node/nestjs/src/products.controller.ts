import { Body, Controller, Delete, Get, Param, Post, Put, Version } from '@nestjs/common';

@Controller({ path: 'products', version: '1' })
export class ProductsController {
  @Get()
  list() {
    return [];
  }

  @Get(':productId')
  one(@Param('productId') productId: string) {
    return { productId };
  }

  @Post()
  create(@Body() body: unknown) {
    return body;
  }

  @Put(':productId')
  @Version('2')
  replace(@Body() body: unknown) {
    return body;
  }

  @Delete(':productId')
  remove() {}
}
