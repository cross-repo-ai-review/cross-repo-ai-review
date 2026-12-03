-- +goose Up
CREATE TABLE `orders` (
  `id` INT UNSIGNED NOT NULL AUTO_INCREMENT,
  `customer` VARCHAR(100) NOT NULL,
  `note` TEXT NULL,
  PRIMARY KEY (`id`),
  KEY `by_customer` (`customer`),
  CONSTRAINT `fk_c` FOREIGN KEY (`customer`) REFERENCES `customers` (`name`)
) ENGINE=InnoDB;
-- +goose Down
DROP TABLE `orders`;
