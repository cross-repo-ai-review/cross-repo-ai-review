ALTER TABLE `orders` MODIFY COLUMN `note` VARCHAR(500) NOT NULL, CHANGE `customer` `buyer` VARCHAR(100) NOT NULL;
RENAME TABLE `orders` TO `purchases`;
